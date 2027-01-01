import { createHash } from "crypto";
import { execute, jsonbParam, queryOne, type Queryable } from "@/lib/db/query";
import { formAnswersOnly } from "@/lib/forms/form-answers";

// BE-116 (audit of January 2027): a public form sent twice with the same answers within a minute is one entry, and the
// visitor gets the answer of the first one again. "The same visitor" is the same open page or the same address. The answer
// of an entry is kept in the transaction that writes it, with ids only; the nightly clean-up removes it (housekeeping.ts).

const WITHIN = "1 minute";

export type FormEntryAnswer = { success: boolean; leadId: string | null; opportunityId: string | null; warnings: string[] };
export type FormPress = { tenantId: string; source: string; keys: string[]; answers: string; formId: string };

/** What makes two presses the same one; null when nothing says who sent it. */
export function formPress(tenantId: string, form: { id: string }, payload: Record<string, unknown>, connection: string | null): FormPress | null {
  const page = payload._metadata && typeof payload._metadata === "object" ? (payload._metadata as Record<string, unknown>).session : null;
  const senders = [typeof page === "string" && /^[\w-]{8,64}$/.test(page) ? ["page", page] : null, connection ? ["address", connection] : null].filter((sender) => sender !== null);
  if (!senders.length) return null;
  const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  // In the order of the form's own questions; the code, the tags and the time of sending are no answers.
  const answers = hash(form.id, formAnswersOnly(form, payload));
  return { tenantId, source: `form:${form.id}`, keys: senders.map((sender) => hash(answers, ...sender)), answers, formId: form.id };
}

/** The answer this press was given less than a minute ago, if it was. */
export async function earlierEntry(press: FormPress | null, client?: Queryable): Promise<FormEntryAnswer | null> {
  if (!press) return null;
  const row = await queryOne<{ result: FormEntryAnswer }>(
    `select "responseSnapshot" as result from "RequestIdempotencyKey"
     where "tenantId" = $1 and source = $2 and "idempotencyKey" = any($3::text[]) and "createdAt" > now() - interval '${WITHIN}'
     order by "createdAt" desc limit 1`,
    [press.tenantId, press.source, press.keys],
    client,
  );
  return row?.result ?? null;
}

/** First in the entry's transaction: presses with the same answers wait here for each other, then look again. */
export async function oneEntryAtATime(press: FormPress | null, client: Queryable) {
  if (press) await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`form-entry:${press.tenantId}:${press.answers}`]);
  return earlierEntry(press, client);
}

export async function keepEntryAnswer(press: FormPress | null, answer: FormEntryAnswer, client: Queryable) {
  if (!press) return;
  await execute(
    `insert into "RequestIdempotencyKey" (id, "tenantId", source, "idempotencyKey", "requestHash", "entityType", "entityId", "responseSnapshot", "createdAt")
     select gen_random_uuid()::text, $1, $2, key, $4, 'FORM', $6, $5::jsonb, clock_timestamp() from unnest($3::text[]) as key
     on conflict ("tenantId", source, "idempotencyKey") do update set "responseSnapshot" = excluded."responseSnapshot", "createdAt" = excluded."createdAt"`,
    [press.tenantId, press.source, press.keys, press.answers, jsonbParam(answer), press.formId],
    client,
  );
}
