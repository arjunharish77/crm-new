import { createHash, randomUUID } from "node:crypto";
import { execute, executeAsSystem, query, queryAsSystem, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { applyMatching, flatFields, type SourceSettings } from "@/lib/capture/sources";
import type { CaptureSettings } from "@/lib/capture/settings";
import type { CapturedField } from "@/lib/capture/rules";
import { FieldRuleError } from "@/lib/field-rules";
import { PhoneValidationError } from "@/lib/phone";
import { isTooLongForLead, TOO_LONG_FOR_LEAD } from "@/lib/record-input";
import { UserError } from "@/lib/user-error";
import type { CountryCode } from "@/lib/phone-formats";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { storable } from "@/lib/capture/values";
import { blockedBy, isUnstorable, personKeys, runCapture, type CaptureActor, type CaptureOutcome, type CaptureRequest } from "@/lib/server/capture/capture";
import { cleanLead } from "@/lib/server/capture/incoming";
import { loadCaptureSettings } from "@/lib/server/capture/settings";
import { readSource, sourceOptions, targetsFor, type SourceOptions, type SourceRow } from "@/lib/server/capture/sources";
import { logSourceAssignment, nextOfTeam } from "@/lib/server/distribution-engine";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { recordAttributionTouch } from "@/lib/server/marketing-journeys";
import { activeStandIn } from "@/lib/server/stand-in";
import { UsageLimitError } from "@/lib/server/usage-limits";

// What a source sends: kept first, then worked off. A sender gets its "received" as soon as the row is there, so a lead
// is never lost to a fault on our side: the worker tries again. What can't become a lead is refused with a reason and
// stays in the source's log with what was sent, until it is tried again or the daily clean-up takes it after 90 days.

const MOST_TRIES = 8;
const LEASE = "3 minutes";
const NAMES_KEPT = 300;

export type Sent = {
  values: Record<string, unknown>;
  /** The sender's own number: the same one twice is one lead. */
  externalId?: string | null;
  campaign?: Record<string, string> | null;
  test?: boolean;
  /** Meta says only which lead it is; it is read later. */
  meta?: { leadId: string; formId: string; pageId: string } | null;
  uploadId?: string | null; rowNumber?: number | null;
};
type Kept = { id: string; /** It was here before, and nothing is to be done with it. */ repeat: boolean; status: string };

const campaignOf = (campaign: Record<string, string> | null | undefined) => {
  const entries = Object.entries(campaign ?? {}).filter(([, value]) => value).slice(0, 12).map(([key, value]) => [storable(key.slice(0, 40)), storable(String(value).slice(0, 200))]);
  return entries.length ? Object.fromEntries(entries) as Record<string, string> : null;
};

/** Keeps what was sent. A lead that was refused before and comes again is tried again with what came now. */
export async function keep(source: Pick<SourceRow, "id" | "tenantId" | "kind">, sent: Sent): Promise<Kept> {
  const flat = flatFields(sent.values), payload = JSON.stringify({ values: flat, ...(sent.meta ? { meta: sent.meta } : {}) });
  const keys = personKeysIn(flat, await getTenantPhoneCountry(source.tenantId));
  const status = sent.test ? "TEST" : "WAITING", externalId = storable(sent.externalId?.slice(0, 300) ?? "") || null;
  const made = await queryOne<{ id: string }>(
    `insert into "CaptureEvent" (id, "tenantId", way, origin, "sourceId", "uploadId", "rowNumber", "externalId", status, reason, campaign, payload, "personKeys", "nextAttemptAt", "finishedAt")
     values ($1, $2, $3, null, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, case when $8 = 'WAITING' then now() end, case when $8 = 'WAITING' then null else now() end)
     on conflict ("sourceId", "externalId") where "sourceId" is not null and "externalId" is not null do nothing returning id`,
    [randomUUID(), source.tenantId, source.kind, source.id, sent.uploadId ?? null, sent.rowNumber ?? null, externalId, status, sent.test ? "A test lead: nothing was made of it." : null, campaignOf(sent.campaign), payload, keys]);
  if (made) {
    await noteReceived(source, Object.keys(flat));
    return { id: made.id, repeat: false, status };
  }
  const again = await queryOne<{ id: string; status: string }>(
    `update "CaptureEvent" set status = 'WAITING', reason = null, payload = $4::jsonb, "personKeys" = $5, attempts = 0, "nextAttemptAt" = now(), "leaseUntil" = null, "finishedAt" = null
      where "tenantId" = $1 and "sourceId" = $2 and "externalId" = $3 and status in ('REFUSED', 'FAILED') returning id, status`, [source.tenantId, source.id, externalId, payload, keys]);
  if (again) return { ...again, repeat: false };
  const before = await queryOne<{ id: string; status: string }>(`select id, status from "CaptureEvent" where "tenantId" = $1 and "sourceId" = $2 and "externalId" = $3`, [source.tenantId, source.id, externalId]);
  if (!before) throw new Error("CAPTURE_EVENT_GONE");
  return { ...before, repeat: true };
}

/** The names of the sender's fields, for the matching: never a value. */
export async function noteReceived(source: Pick<SourceRow, "id" | "tenantId">, names: string[]) {
  await execute(
    `update "CaptureSource" set "lastReceivedAt" = now(), "seenFields" = case when $3::text[] <@ "seenFields" then "seenFields" else (select coalesce(array_agg(name order by at), '{}') from (select name, min(at) as at from unnest("seenFields" || $3::text[]) with ordinality as t(name, at) group by name order by min(at) limit ${NAMES_KEPT}) names) end
      where "tenantId" = $1 and id = $2`, [source.tenantId, source.id, names.slice(0, NAMES_KEPT)]);
}

// ---- Working it off ---------------------------------------------------------------------------------------------

export type Setup = { source: SourceRow; options: SourceOptions; settings: CaptureSettings; actorId: string | null };
export async function setupFor(tenantId: string, sourceId: string): Promise<Setup | null> {
  const source = await readSource(tenantId, sourceId);
  if (!source) return null;
  const [options, settings, actorId] = await Promise.all([sourceOptions(tenantId), loadCaptureSettings(tenantId), activeStandIn(tenantId)]);
  return { source, options, settings, actorId };
}

export class Refused extends Error {}

/** Why something can't become a lead, in words for the log and the sender; null for a fault that may be over the next time. */
export function refusalOf(error: unknown): string | null {
  if (error instanceof Refused || error instanceof FieldRuleError || error instanceof PhoneValidationError || error instanceof UserError) return error.message.slice(0, 500);
  if (isTooLongForLead(error)) return TOO_LONG_FOR_LEAD;
  if (error instanceof UsageLimitError) return error.explanation.slice(0, 500);
  const rule = blockedBy(error);
  if (rule !== null) return `The duplicate rule “${rule}” doesn't allow this lead.`.slice(0, 500);
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("FEATURE_DISABLED") || message.startsWith("MODULE_DISABLED")) return "Leads are switched off for this workspace.";
  if (isUnstorable(error)) return "One of the values can't be stored, for example a number with too many digits.";
  return null;
}

type Prepared = { request: Omit<CaptureRequest<null>, "answer">; fields: string[] };
/** What was sent, as a capture. Throws `Refused` when nobody can be reached with it. */
export async function prepare(setup: Setup, sent: { values: Record<string, unknown>; externalId?: string | null; campaign?: Record<string, string> | null }): Promise<Prepared> {
  const { source, options, settings } = setup, { tenantId } = source, own: SourceSettings = source.settings;
  if (!setup.actorId) throw new Refused("Nobody in the workspace is active, so there is no one to give the lead to.");
  const fields = targetsFor(own, options), matched = applyMatching(flatFields(sent.values), own, fields);
  matched.lead.source ??= own.leadSource || source.name;
  const { payload } = await cleanLead(tenantId, matched.lead, { lenient: true });
  if (!payload.phone && !payload.email) throw new Refused(matched.lead.phone || matched.lead.email ? "Neither the phone number nor the email address is right." : "There is no phone number and no email address in it.");
  const actor: CaptureActor = { id: setup.actorId, tenantId, isTenantAdmin: true, changeSource: { kind: "LEAD_SOURCE", id: source.id, label: source.name } };
  const campaign = campaignOf({ ...sent.campaign, ...(matched.campaign ? { campaign: matched.campaign } : {}) });
  // Anybody can type somebody else's number into an ad's form; an agency answers for what it sends.
  const type = own.makes === "BOTH" ? options.types.find((item) => item.id === own.typeId) : undefined;
  let given: string | null = null;
  return {
    fields: matched.unmatched,
    request: {
      actor, settings, origin: { way: source.kind, sourceId: source.id, externalId: sent.externalId ?? null, campaign, own: own.own, lenient: true, unproven: source.kind === "AGENCY" ? [] : ["phone", "email"] },
      lead: { values: matched.lead }, note: matched.note,
      opportunity: own.makes === "BOTH" ? { typeId: own.typeId ?? "", values: matched.opportunity, newStageId: own.stageId, standInTitle: own.title || type?.name } : null,
      ownerFor: async (tx) => {
        const { to, id } = own.assign;
        if (to === "PERSON") given = options.people.some((person) => person.id === id) ? id : null;
        else if (to === "TEAM" && id) {
          // One lead of a team at a time, so that two at once go to two people.
          await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`capture-team:${tenantId}:${id}`]);
          given = await nextOfTeam(tenantId, id, tx);
        }
        return given;
      },
      also: async (tx, outcome) => {
        if (outcome.lead?.result === "CREATED" && given) await logSourceAssignment(tenantId, outcome.lead.leadId, given, actor.changeSource!, `Lead source “${source.name}”`, tx);
      },
    },
  };
}

export type Done = { state: "DONE"; outcome: CaptureOutcome } | { state: "REFUSED"; reason: string } | { state: "LATER" } | { state: "GONE" };
type EventRow = { id: string; tenantId: string; sourceId: string | null; uploadId: string | null; externalId: string | null; campaign: Record<string, string> | null; payload: { values?: Record<string, unknown>; meta?: Sent["meta"] } | null; attempts: number };

/** Reads a lead from Meta by its number. Put in by meta.ts, which needs this file's functions itself. */
type ReadMeta = (setup: Setup, meta: NonNullable<Sent["meta"]>) => Promise<{ values: Record<string, unknown>; campaign: Record<string, string>; test: boolean }>;
let readMeta: ReadMeta | null = null;
export const setMetaReader = (read: ReadMeta) => { readMeta = read; };

const CLAIM = (where: string, limit: number) =>
  `with due as materialized (select x.id from "CaptureEvent" x join "Tenant" t on t.id = x."tenantId" and t.status = 'ACTIVE'
                              where x.status = 'WAITING' and x."nextAttemptAt" <= now() and (x."leaseUntil" is null or x."leaseUntil" < now()) and ${where}
                              order by (x."uploadId" is not null), x."nextAttemptAt" limit ${limit} for update of x skip locked)
   update "CaptureEvent" e set attempts = e.attempts + 1, "leaseUntil" = now() + interval '${LEASE}' from due where e.id = due.id
   returning e.id, e."tenantId", e."sourceId", e."uploadId", e."externalId", e.campaign, e.payload, e.attempts`;

/** One claimed row. Never throws. */
async function work(event: EventRow, setups: Map<string, Promise<Setup | null>>): Promise<Done> {
  const refuse = async (reason: string): Promise<Done> => {
    await execute(`update "CaptureEvent" set status = 'REFUSED', reason = $3, "nextAttemptAt" = null, "leaseUntil" = null, "finishedAt" = now() where "tenantId" = $1 and id = $2 and status = 'WAITING'`, [event.tenantId, event.id, reason]);
    return { state: "REFUSED", reason };
  };
  try {
    if (!event.sourceId) return await refuse("The source it came from no longer exists.");
    const key = event.sourceId;
    if (!setups.has(key)) setups.set(key, setupFor(event.tenantId, key));
    const setup = await setups.get(key)!;
    if (!setup || setup.source.archivedAt) return await refuse("The source it came from was removed.");
    let sent = { values: event.payload?.values ?? {}, externalId: event.externalId, campaign: event.campaign };
    const meta = event.payload?.meta;
    if (meta && !Object.keys(sent.values).length) {
      if (!readMeta) throw new Error("META_READER_MISSING");
      const read = await readMeta(setup, meta), flat = flatFields(read.values);
      sent = { ...sent, values: flat, campaign: { ...event.campaign, ...read.campaign } };
      // Kept, so that it isn't asked for again when the rest has to be tried twice.
      await execute(`update "CaptureEvent" set payload = $3::jsonb, campaign = $4, "personKeys" = $5 where "tenantId" = $1 and id = $2`, [event.tenantId, event.id, JSON.stringify({ values: flat, meta }), campaignOf(sent.campaign), personKeysIn(flat, await getTenantPhoneCountry(event.tenantId))]);
      await noteReceived(setup.source, Object.keys(flat));
      if (read.test) {
        await execute(`update "CaptureEvent" set status = 'TEST', reason = 'A test lead: nothing was made of it.', "nextAttemptAt" = null, "leaseUntil" = null, "finishedAt" = now() where "tenantId" = $1 and id = $2`, [event.tenantId, event.id]);
        return { state: "GONE" };
      }
    }
    const { request } = await prepare(setup, sent);
    // A real one, not a try: a new value of a dropdown may become an option (lib/server/new-options.ts).
    request.actor.newOptions = [];
    const { outcome } = await runCapture<null>({
      ...request, eventId: event.id, answer: () => null,
      // Two workers with the same row, after a lease ran out: the second finds it done.
      guard: async (tx) => {
        const now = (await tx.query<{ status: string }>(`select status from "CaptureEvent" where "tenantId" = $1 and id = $2 for update`, [event.tenantId, event.id])).rows[0];
        if (now?.status !== "WAITING") throw new Error("CAPTURE_EVENT_TAKEN");
      },
    });
    if (!outcome) return { state: "GONE" };
    if (outcome.lead) await recordAttributionTouch(request.actor as never, { recordType: "LEAD", recordId: outcome.lead.leadId, channel: "OTHER", source: setup.source.name, campaign: request.origin.campaign?.campaign ?? null, metadata: { sourceId: setup.source.id, eventId: event.id } }).catch(() => undefined);
    return { state: "DONE", outcome };
  } catch (error) {
    if (error instanceof Error && error.message === "CAPTURE_EVENT_TAKEN") return { state: "GONE" };
    const reason = refusalOf(error);
    if (reason) return refuse(reason);
    logEvent(event.attempts >= MOST_TRIES ? "error" : "warn", "capture_event_failed", { eventId: event.id, tenantId: event.tenantId, sourceId: event.sourceId, attempts: event.attempts, error: errorDetail(error) });
    const said = error instanceof LaterError ? error.message : "Something went wrong on our side.";
    await execute(
      `update "CaptureEvent" set status = case when attempts >= ${MOST_TRIES} then 'FAILED' else 'WAITING' end, reason = $3, "leaseUntil" = null, "finishedAt" = case when attempts >= ${MOST_TRIES} then now() end,
              "nextAttemptAt" = case when attempts >= ${MOST_TRIES} then null else now() + make_interval(secs => least(7200, 30 * power(3, attempts - 1))) end where "tenantId" = $1 and id = $2 and status = 'WAITING'`, [event.tenantId, event.id, said.slice(0, 500)]);
    return { state: "LATER" };
  }
}
/** A fault that may be over soon, with words the admin may read. */
export class LaterError extends Error {}
/** The phone numbers and emails among the values, so that a privacy delete finds the row. `country`: the workspace's own, for numbers without a code. */
export const personKeysIn = (flat: Record<string, string>, country: CountryCode) => [...new Set(Object.values(flat).flatMap((value) => (value.length > 254 ? [] : value.includes("@") ? personKeys({ email: value }) : /^[+\d\s().-]{7,25}$/.test(value) ? personKeys({ phone: value }, country) : [])))].slice(0, 20);

/** This one row, now: for a sender that waits for the answer. */
export async function processNow(tenantId: string, eventId: string): Promise<Done> {
  return runInWorkspace(tenantId, async () => {
    const event = (await query<EventRow>(CLAIM(`x.id = $1 and x."tenantId" = $2`, 1), [eventId, tenantId]))[0];
    return event ? work(event, new Map()) : { state: "GONE" };
  });
}

/** The worker's turn: whatever is due, single leads before the rows of files, until the time is up. */
export async function processDue(options: { until?: number; atOnce?: number; tenantId?: string } = {}): Promise<{ done: number; refused: number; later: number }> {
  const until = options.until ?? Date.now() + 45_000, result = { done: 0, refused: 0, later: 0 };
  while (Date.now() < until) {
    // Every workspace's rows: claimed by the system, then each worked off inside its own workspace.
    const events = await queryAsSystem<EventRow>(CLAIM(options.tenantId ? `x."tenantId" = $1` : "true", 40), options.tenantId ? [options.tenantId] : []);
    if (!events.length) break;
    const setups = new Map<string, Promise<Setup | null>>(), queue = [...events];
    await Promise.all(Array.from({ length: options.atOnce ?? 3 }, async () => {
      for (let event = queue.shift(); event; event = queue.shift()) {
        const item = event;
        // Out of time: given back for the next turn, and not counted as a try.
        if (Date.now() > until + 10_000) { await executeAsSystem(`update "CaptureEvent" set "leaseUntil" = null, attempts = greatest(0, attempts - 1) where id = $1 and status = 'WAITING'`, [item.id]); continue; }
        const done = await runInWorkspace(item.tenantId, () => work(item, setups)).catch((): Done => ({ state: "LATER" }));
        if (done.state === "DONE") result.done += 1; else if (done.state === "REFUSED") result.refused += 1; else if (done.state === "LATER") result.later += 1;
      }
    }));
  }
  return result;
}

/** Tries again what was refused or given up on: one row, or all of a source. */
export async function tryAgain(tenantId: string, sourceId: string, eventId: string | null): Promise<number> {
  return execute(
    `update "CaptureEvent" set status = 'WAITING', reason = null, attempts = 0, "nextAttemptAt" = now(), "leaseUntil" = null, "finishedAt" = null
      where "tenantId" = $1 and "sourceId" = $2 and status in ('REFUSED', 'FAILED') and payload is not null and ($3::text is null or id = $3)`, [tenantId, sourceId, eventId]);
}

// ---- Trying it out ----------------------------------------------------------------------------------------------

export type TryOut = { result: "CREATED" | "UPDATED" | "UNCHANGED" | "REFUSED"; reason: string | null; matchedBy: string | null; lead: CapturedField[]; opportunity: { result: string; fields: CapturedField[] } | null; warning: string | null; owner: string | null; unmatched: string[]; note: string | null };
/** What would come of these values. Everything is taken back, so nobody is told and nothing is counted. */
export async function tryOut(source: SourceRow, values: Record<string, unknown>): Promise<TryOut> {
  const setup = await setupFor(source.tenantId, source.id);
  if (!setup) throw new Error("SOURCE_NOT_FOUND");
  const using = { ...setup, source }, empty = { matchedBy: null, lead: [], opportunity: null, warning: null, owner: null, note: null };
  let unmatched: string[] = [];
  try {
    const { request, fields } = await prepare(using, { values });
    unmatched = fields;
    let owner: string | null = null;
    const { outcome } = await runCapture<null>({ ...request, ownerFor: async (tx) => (owner = await request.ownerFor!(tx)), dryRun: true, answer: () => null });
    const lead = outcome?.lead;
    const ownerId = lead?.result === "CREATED" ? owner : lead?.ownerId ?? null;
    return {
      result: lead?.result ?? "UNCHANGED", reason: null, matchedBy: lead?.matchedBy ?? null, lead: lead?.fields ?? [], opportunity: outcome?.opportunity ? { result: outcome.opportunity.result, fields: outcome.opportunity.fields } : null,
      warning: outcome?.warning ?? null, owner: ownerId ? setup.options.people.find((person) => person.id === ownerId)?.name ?? null : null, unmatched, note: request.note ?? null,
    };
  } catch (error) {
    const reason = refusalOf(error);
    if (!reason) throw error;
    return { ...empty, result: "REFUSED", reason, unmatched };
  }
}

/** The number an agency's system gave, with a print of what it sent: the same again is one, a correction is a new one. */
export const agencyExternalId = (reference: string | null, values: Record<string, string>) =>
  (reference ? `${reference.replaceAll("#", "").slice(0, 200)}#${createHash("sha256").update(JSON.stringify(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1)))).digest("hex").slice(0, 24)}` : null);
