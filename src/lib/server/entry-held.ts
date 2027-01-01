import { execute, query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { ENTRY_CALLS_A_DAY, ENTRY_MESSAGES_A_DAY, HOLD_HOURS, type EntryKind, type EntryLimits, type HeldEntry, type HeldList, type HeldPlace, type HeldState } from "@/lib/entry-hold";
import { ENTRY_HOLD } from "@/lib/repositories/automations-postgres";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { currentEntryOrigin, type EntryOrigin } from "@/lib/server/entry-origin";
import { entryDay, giveBackEntry, holdContact, takeEntry, tellAdmins, type HeldPayload, type HeldStep } from "@/lib/server/entry-hold";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { contactOfStep, dropStep, enquiryBot, heldRows, isGone, mayNotRead, settleStep, stepHidesFrom, type Row } from "@/lib/server/mcp/held-contact";
import { mayHoldMessages, TEXT_LEFT_OUT } from "@/lib/server/merged-fields";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { hideContactsInText, isFieldHidden, visibleAddress } from "@/lib/server/record-privacy";
import { hiddenSources } from "@/lib/server/whatsapp/blanks";

// Messages and calls above the day's number of entries without a code (entry-hold.ts): what the workspace's admins see,
// and what releasing, dropping and the end of the time do. Releasing only lets the waiting work go on: who is written to
// or called, when, and whether that is allowed at all is decided where it always is, at that moment.
//
// A decision is one statement that only an undecided row takes, so two admins at once, or an admin and the end of the
// time, never both count. What it does is then done row by row, each in a transaction that holds the row: a few at once,
// many by the job `entries.held`. Until it is done the row stays WAITING with its decision and is due at once.

type HeldRow = { id: string; tenantId: string; kind: EntryKind; what: "STEP" | "FIRST_CALL" | "BOT_CALL"; queueId: string | null; source: "FORM" | "PORTAL"; sourceId: string | null; leadId: string | null; opportunityId: string | null; payload: HeldPayload; state: HeldState; createdAt: Date; expiresAt: Date; decidedAt: Date | null; decidedBy: string | null; note: string | null };
type Viewer = { id: string; tenantId: string; [key: string]: unknown };

/** The call of a voice bot to a new enquiry: counted, or kept for the admins. Nobody to call, or not after such an entry: as always. */
export async function countedEnquiryCall<T extends { callId: string | null; reason: string | null } | null>(tenantId: string, lead: { id: string; source?: unknown }, call: () => Promise<T>): Promise<T | null> {
  const origin = currentEntryOrigin();
  if (!origin) return call();
  const isMade = await runInWorkspace(tenantId, async () => !!(await queryOne(`select id from "Lead" where "tenantId" = $1 and id = $2 and coalesce(phone, '') <> ''`, [tenantId, lead.id])) && !!(await enquiryBot(tenantId, lead.source)));
  if (!isMade) return call();
  const taken = await takeEntry(tenantId, "CALL");
  if (!taken) {
    await runInWorkspace(tenantId, () => withTransaction({ id: "", tenantId }, (tx) => holdContact(tx, { tenantId, origin, kind: "CALL", what: "BOT_CALL", leadId: lead.id, payload: {} })));
    await tellAdmins(tenantId, "CALL");
    return null;
  }
  let isQueued = false;
  try {
    const made = await call();
    isQueued = !!made?.callId && !made.reason;
    return made;
  } finally {
    if (!isQueued) await giveBackEntry(taken);
  }
}

// ---- What the admins see -----------------------------------------------------------------------------------

/** Undecided, in time, and about somebody who is still there. */
const OPEN = `h."tenantId" = $1 and h."state" = 'WAITING' and h."decidedAt" is null and h."expiresAt" > now() and not (h."leadId" is null and (h."what" <> 'STEP' or h."payload" ->> 'recordType' = 'LEAD'))`;
export type HeldFilter = { kind?: EntryKind | null; source?: "FORM" | "PORTAL" | null; sourceId?: string | null };
const filterSql = (filter: HeldFilter, values: unknown[]) => (["kind", "source", "sourceId"] as const).map((key) => (filter[key] ? ` and h."${key}" = $${values.push(filter[key])}` : "")).join("");

const CHANNELS: Record<string, string> = { sms: "SMS", whatsapp: "WhatsApp message" };
const FIRST_CALL_MESSAGES: Record<string, string> = { afterHours: "First calls: the message outside working hours", missed: "First calls: the message after a missed call", bot: "First calls: the message after the voice bot's call" };

/** What waits in one row, in words. Without the message's text: that needs the record's values (contactOfStep). */
async function wordsOf(tenantId: string, row: Pick<HeldRow, "what" | "payload"> & { source?: unknown; step?: Row | null }): Promise<{ what: string; by: string }> {
  if (row.what === "BOT_CALL") return { what: `Call by the voice bot ${(await enquiryBot(tenantId, row.source))?.name ?? ""}`.trim(), by: "The voice bot that calls new enquiries" };
  if (row.what === "FIRST_CALL") return row.payload.firstCallId ? { what: CHANNELS[row.payload.channel ?? ""] ?? "Message", by: FIRST_CALL_MESSAGES[row.payload.message ?? ""] ?? "First calls" } : { what: "Phone call to a new lead", by: "First calls" };
  const isCall = row.payload.step === "call_with_voice_bot", name = row.step?.name ? `Automation: ${row.step.name}`.replace(/^Automation: \[Journey\] /, "Journey: ") : "An automation that was deleted";
  return { what: isCall ? "Call by a voice bot" : "Message", by: name };
}

async function entryOf(viewer: Viewer, row: HeldRow & { leadName: string | null; phone: string | null; leadSource: string | null; place: string | null }, step: Row | undefined, isHidden: boolean): Promise<HeldEntry> {
  const { tenantId } = viewer, recordId = row.payload.recordId ?? "";
  const words = await wordsOf(tenantId, { ...row, source: row.leadSource, step });
  const seen = step && !isGone(step, row.payload as HeldStep) ? await contactOfStep(viewer, step, row.phone, []).catch(() => null) : null;
  const who = row.leadId ? (isFieldHidden(viewer as never, "leads", "name") ? "A lead" : hideContactsInText(viewer as never, row.leadName) || "Unnamed lead") : row.payload.recordType === "CASE" ? "A case" : "A record";
  return {
    id: row.id, kind: row.kind, what: seen?.what ?? words.what, by: words.by, who,
    href: row.leadId ? `/dashboard/leads/${row.leadId}` : row.payload.recordType === "CASE" ? `/dashboard/cases/${recordId}` : null,
    to: seen ? seen.to : row.phone ? visibleAddress(viewer as never, row.phone) ?? "Hidden from you" : "No phone number",
    text: isHidden ? TEXT_LEFT_OUT : [seen?.subject, seen?.text].filter(Boolean).join("\n") || null, isHidden,
    source: row.source, sourceId: row.sourceId, from: row.place ?? (row.source === "FORM" ? "A form that was deleted" : "A portal that was deleted"),
    createdAt: new Date(row.createdAt).toISOString(), expiresAt: new Date(row.expiresAt).toISOString(),
  };
}

// An admin can have hidden fields too. They neither read nor release a message that shows one (owner, 27 Dec 2026): it
// waits for another admin, or for the end of its time. Dropping it is always allowed.

/** Nothing is hidden from this person: then no message is looked at. */
const seesEverything = (viewer: Viewer) => !mayHoldMessages(viewer as never) && !["name", "phone", "email"].some((field) => isFieldHidden(viewer as never, "leads", field));
/** What a first call's message fills a blank with; the time and the link are no fields. */
const FIRST_CALL_FIELDS: Record<string, string> = { name: "lead.name", firstName: "lead.name", agent: "owner.name" };

/**
 * What waits and fits `some`, and which of it has a message that shows a field hidden from this person. One look for
 * each step and kind of record (or each way a first call's message is filled), however many wait.
 */
async function lookAt(viewer: Viewer, some: string, values: unknown[]): Promise<{ ids: string[]; hidden: Set<string> }> {
  const groups = await query<{ ids: string[]; what: HeldRow["what"]; queueId: string | null; step: string | null; channel: string | null; blanks: Record<string, { from?: string }> | null }>(
    `select array_agg(h.id) as ids, h."what", min(q.id) as "queueId", h."payload" ->> 'step' as step, h."payload" ->> 'channel' as channel,
            f.settings #> (case when h."payload" ->> 'message' = 'bot' then array['bot', 'message'] else array[h."payload" ->> 'message'] end || array[h."payload" ->> 'channel', 'blanks']) as blanks
       from "HeldContact" h
       left join "AutomationQueue" q on q."tenantId" = h."tenantId" and q.id = h."queueId" and h."what" = 'STEP'
       left join "Opportunity" o on o."tenantId" = h."tenantId" and o.id = q."entityId" and q."entityType" = 'OPPORTUNITY'
       left join "FirstCall" f on f."tenantId" = h."tenantId" and f.id = h."payload" ->> 'firstCallId' and h."what" = 'FIRST_CALL'
      where ${OPEN}${some}
      group by h."what", step, h."payload" ->> 'message', channel, blanks, q."automationId", q."waitingNodeId", q."entityType", o."opportunityTypeId", coalesce(q.record ->> 'opportunityId', '') <> '', jsonb_typeof(q.record -> 'portal')`, values);
  const rows = new Map((await heldRows(viewer.tenantId, groups.flatMap(({ queueId }) => (queueId ? [{ kind: "STEP", queueId } as never] : [])))).map((row) => [row.id, row]));
  const hidden = new Set<string>();
  for (const group of groups) {
    const row = rows.get(group.queueId ?? "");
    if (group.what === "STEP" ? row && !isGone(row, { step: group.step ?? "" }) && (await stepHidesFrom(viewer, row)) : await blanksHideFrom(viewer, group)) for (const id of group.ids) hidden.add(id);
  }
  return { ids: groups.flatMap((group) => group.ids), hidden };
}
/** The same two rules as for what was sent: an SMS is held back for the fields it was filled with, a WhatsApp message for its blanks. */
async function blanksHideFrom(viewer: Viewer, { channel, blanks }: { channel: string | null; blanks: Record<string, { from?: string }> | null }): Promise<boolean> {
  const fields = [...new Set(Object.values(blanks ?? {}).flatMap((blank) => FIRST_CALL_FIELDS[blank?.from ?? ""] ?? []))];
  if (!fields.length) return false;
  if (channel === "whatsapp") return hiddenSources(viewer as never, fields).size > 0;
  return mayNotRead(viewer, { entityType: "LEAD", entityId: "" }, null, fields);
}

const PLACE = `case when h."source" = 'FORM' then (select f.name from "Form" f where f."tenantId" = h."tenantId" and f.id = h."sourceId") else (select p.name from "Portal" p where p."tenantId" = h."tenantId" and p.id = h."sourceId") end`;

/** What waits, the newest first. */
export async function listHeld(viewer: Viewer, filter: HeldFilter, wantedPage = 1, size = 25): Promise<HeldList> {
  const { tenantId } = viewer, values: unknown[] = [tenantId], where = `${OPEN}${filterSql(filter, values)}`;
  const places = await query<HeldPlace & { messages: number; calls: number }>(
    `select h."source", coalesce(h."sourceId", '') as "sourceId", coalesce(${PLACE}, case when h."source" = 'FORM' then 'Deleted form' else 'Deleted portal' end) as name, count(*)::int as waiting, count(*) filter (where h."kind" = 'MESSAGE')::int as messages, count(*) filter (where h."kind" = 'CALL')::int as calls
       from "HeldContact" h where ${OPEN} group by h."tenantId", h."source", h."sourceId" order by 3, 2 limit 500`, [tenantId]);
  const counted = await queryOne<{ total: number; until: Date }>(`select count(*)::int as total, now() as until from "HeldContact" h where ${where}`, values);
  const total = counted?.total ?? 0, pages = Math.max(1, Math.ceil(total / size)), page = Math.min(Math.max(1, wantedPage), pages);
  const rows = total ? await query<Parameters<typeof entryOf>[1]>(
    `select h.*, l.name as "leadName", l.phone, l.source as "leadSource", ${PLACE} as place from "HeldContact" h left join "Lead" l on l."tenantId" = h."tenantId" and l.id = h."leadId"
      where ${where} order by h."createdAt" desc, h.id limit $${values.length + 1} offset $${values.length + 2}`, [...values, size, (page - 1) * size]) : [];
  const steps = new Map((await heldRows(tenantId, rows.filter((row) => row.queueId).map((row) => ({ kind: "STEP", ...(row.payload as HeldStep), run: null })))).map((step) => [step.id, step]));
  const ids = rows.map((row) => row.id), hidden = ids.length && !seesEverything(viewer) ? (await lookAt(viewer, ` and h.id = any($2::text[])`, [tenantId, ids])).hidden : new Set<string>();
  const entries: HeldEntry[] = [];
  for (const row of rows) entries.push(await entryOf(viewer, row, steps.get(row.queueId ?? ""), hidden.has(row.id)));
  return {
    entries, total, page, pages, places: places.map(({ source, sourceId, name, waiting }) => ({ source, sourceId, name, waiting })),
    waiting: { MESSAGE: places.reduce((sum, place) => sum + place.messages, 0), CALL: places.reduce((sum, place) => sum + place.calls, 0) },
    until: new Date(counted?.until ?? Date.now()).toISOString(),
  };
}

// ---- What a decision does ----------------------------------------------------------------------------------

/** So many are done in the request itself; the job does the rest. */
const AT_ONCE = 20;
export type HeldDecision = { decided: number; /** Done by the job within a minute. */ later: number; went: number; failed: string[]; /** Not released: the message shows a field that is hidden from this admin. */ leftOut: number };

/** Release or drop: these, or all that fit a filter and were there when the list was read. */
export async function decideHeld(user: AuditWriter & Viewer, decision: "RELEASE" | "DROP", which: { ids: string[] } | { all: HeldFilter & { until: string } }): Promise<HeldDecision> {
  const { tenantId } = user;
  const fit = (values: unknown[]) => ("ids" in which ? ` and h.id = any($${values.push(which.ids)}::text[])` : `${filterSql(which.all, values)} and h."createdAt" <= $${values.push(which.all.until)}::timestamptz + interval '1 millisecond'`);
  let leftOut = 0, chosen: string[] | null = null;
  if (decision === "RELEASE" && !seesEverything(user)) {
    const looked: unknown[] = [tenantId], { ids: open, hidden } = await lookAt(user, fit(looked), looked);
    // Only what was looked at goes into the decision: nothing that came in since.
    leftOut = hidden.size; chosen = open.filter((id) => !hidden.has(id));
  }
  const values: unknown[] = [tenantId, user.id, JSON.stringify({ decision })];
  const some = chosen ? ` and h.id = any($${values.push(chosen)}::text[])` : fit(values);
  const ids = await withTransaction({ id: user.id, tenantId }, async (tx) => {
    const rows = await query<{ id: string }>(`update "HeldContact" h set "decidedAt" = now(), "decidedBy" = $2, "payload" = h."payload" || $3::jsonb, "expiresAt" = now() where ${OPEN}${some} returning h.id`, values, tx);
    if (rows.length) await writeAuditRow(user, { action: decision === "RELEASE" ? "HELD_CONTACT_RELEASED" : "HELD_CONTACT_DROPPED", entityType: "HELD_CONTACT", entityId: rows[0]!.id, after: { count: rows.length, ...("all" in which ? { kind: which.all.kind ?? null, source: which.all.source ?? null, sourceId: which.all.sourceId ?? null } : {}) } }, tx);
    return rows.map((row) => row.id);
  });
  const answer: HeldDecision = { decided: ids.length, later: ids.length > AT_ONCE ? ids.length : 0, went: 0, failed: [], leftOut };
  if (answer.later) return answer;
  for (const id of ids) {
    const done = await settleHeld(tenantId, id);
    if (!done) answer.later++;
    else if (done.state === "FAILED") answer.failed.push(done.note ?? "");
    else answer.went++;
  }
  return answer;
}

type Done = { state: HeldState; note: string | null };
const GONE = "It was taken back in the meantime: the person left the journey, or the automation was deleted", DELETED = "The lead was deleted", OFF = "The automation was switched off", TAKEN_OUT = "This step was taken out of the automation", MERGED = "The lead was merged into another one";

/** A step of an automation, and the steps that wait for it, in the transaction that holds the row: both change, or neither. */
async function settleSteps(tx: Queryable, row: HeldRow, outcome: HeldState, isLeadGone: boolean): Promise<Done> {
  const { tenantId, payload } = row, steps = [payload as HeldStep, ...(payload.with ?? [])];
  const found = new Map((await heldRows(tenantId, steps.map((step) => ({ kind: "STEP", ...step, run: null })), tx, true)).map((entry) => [entry.id, entry]));
  const main = found.get(payload.queueId!);
  // A merge moves the row to the lead that stays; the step still holds the number and the choices of the other one.
  const isMerged = payload.recordType === "LEAD" && row.leadId !== payload.recordId;
  const problem = outcome !== "RELEASED" ? null : isLeadGone ? DELETED : isMerged ? MERGED : !main ? GONE : !main.on ? OFF : isGone(main, payload as HeldStep) ? TAKEN_OUT : null;
  const why = problem ?? (outcome === "DROPPED" ? "An admin dropped it" : `Nobody decided within ${HOLD_HOURS} hours`);
  let at = 0;
  for (const step of steps) {
    const entry = found.get(step.queueId);
    if (!entry) continue;
    if (outcome !== "RELEASED" || problem) { await dropStep(tx, tenantId, entry, step, outcome, why, `ENTRY_CONTACT_${problem ? "FAILED" : outcome}`); continue; }
    const { held: _held, ...origin } = entry.record[ENTRY_HOLD] as EntryOrigin & { held?: boolean };
    await execute(`update "AutomationQueue" set status = 'PENDING', "runAt" = now() + make_interval(secs => $3::float8 / 1000), record = record || $4::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'HELD'`,
      [tenantId, entry.id, at++, JSON.stringify({ [ENTRY_HOLD]: { ...origin, ...(step.waits ? { waits: true } : { only: true }) } })], tx);
    await settleStep(tx, tenantId, entry, { status: "COMPLETED", result: "An admin released it" });
  }
  return { state: problem ? "FAILED" : outcome, note: problem };
}

/** A first call, one of its messages, or the bot's call. Each can be started twice without calling or writing twice, so a stop in between loses nothing. */
async function startHeld(row: HeldRow): Promise<string | null> {
  const { tenantId, leadId, payload } = row;
  if (row.what === "BOT_CALL") {
    const [{ queueEnquiryVoiceBotCall }, lead] = await Promise.all([import("@/lib/server/voice-bot-calls"), queryOne<{ id: string; source: string | null }>(`select id, source from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, leadId])]);
    const made = lead && await queueEnquiryVoiceBotCall(tenantId, lead);
    if (!made) return "No voice bot calls new enquiries of this source any more";
    return made.reason ? "The voice bot may not call this number, or calls it already" : null;
  }
  if (!payload.firstCallId) {
    if (await queryOne(`select id from "FirstCall" where "tenantId" = $1 and "leadId" = $2 and "createdAt" > $3`, [tenantId, leadId, row.createdAt])) return "Somebody calls this lead already";
    const { startFirstCall } = await import("@/lib/server/first-call/start");
    const opportunity = payload.opportunityId && await queryOne<{ id: string }>(`select id from "Opportunity" where "tenantId" = $1 and id = $2`, [tenantId, payload.opportunityId]);
    return (await startFirstCall(tenantId, { start: payload.start as "NEW" | "REPEAT", leadId, opportunityId: opportunity ? opportunity.id : null })) ? null : "No rule for first calls fits any more, or the lead was just spoken to";
  }
  const [{ callById }, { sendFirstCallMessage }] = await Promise.all([import("@/lib/server/first-call/store"), import("@/lib/server/first-call/messages")]);
  const call = await callById(tenantId, payload.firstCallId), channel = payload.channel as "sms" | "whatsapp";
  if (!call) return "The first call it belongs to is gone";
  // "We call you tomorrow", "we couldn't reach you": not any more.
  if (payload.message !== "bot" && (call.reachedAt || (payload.message === "afterHours" && (call.calls > 0 || call.endedAt)))) return "The lead was called in the meantime";
  const sent = (await sendFirstCallMessage(call, payload.message as "missed", { released: channel }))[channel];
  return sent?.sent ? null : "It couldn't be sent: the number is blocked, or the template or the channel is off";
}

const TRIES = 5;
/** Does what was decided about one row, or ends one that nobody decided on. Null: somebody else is at it, or it is done. */
export async function settleHeld(tenantId: string, id: string): Promise<Done | null> {
  return runInWorkspace(tenantId, async () => {
    try {
      return await withTransaction({ id: "", tenantId }, async (tx) => {
        const row = await queryOne<HeldRow>(`select * from "HeldContact" where "tenantId" = $1 and id = $2 and "state" = 'WAITING' and "expiresAt" <= now() for update skip locked`, [tenantId, id], tx);
        if (!row) return null;
        const outcome: HeldState = !row.decidedAt ? "EXPIRED" : row.payload.decision === "RELEASE" ? "RELEASED" : "DROPPED";
        const isLeadGone = row.what !== "STEP" || row.payload.recordType === "LEAD" ? !row.leadId || !(await queryOne(`select id from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, row.leadId], tx)) : false;
        let done: Done = { state: outcome, note: null };
        if (row.what === "STEP") done = await settleSteps(tx, row, outcome, isLeadGone);
        else if (outcome === "RELEASED") { const problem = isLeadGone ? DELETED : await startHeld(row); if (problem) done = { state: "FAILED", note: problem }; }
        await execute(`update "HeldContact" set "state" = $3, "note" = $4, "decidedAt" = coalesce("decidedAt", now()), "payload" = "payload" - 'decision' - 'tries' where "tenantId" = $1 and id = $2`, [tenantId, id, done.state, done.note], tx);
        return done;
      });
    } catch (error) {
      logEvent("error", "entry_held_failed", { tenantId, heldId: id, error: errorDetail(error) });
      // Again in a few minutes, so that one of them never holds up the others; then it is given up, visibly.
      await execute(`update "HeldContact" set "payload" = "payload" || jsonb_build_object('tries', coalesce(("payload" ->> 'tries')::int, 0) + 1), "expiresAt" = now() + interval '5 minutes',
          "state" = case when coalesce(("payload" ->> 'tries')::int, 0) + 1 >= $3 then 'FAILED' else "state" end, "note" = case when coalesce(("payload" ->> 'tries')::int, 0) + 1 >= $3 then $4 else "note" end, "decidedAt" = coalesce("decidedAt", case when coalesce(("payload" ->> 'tries')::int, 0) + 1 >= $3 then now() end)
        where "tenantId" = $1 and id = $2 and "state" = 'WAITING'`, [tenantId, id, TRIES, "Something went wrong on our side"]).catch(() => undefined);
      return null;
    }
  });
}

/** Worker job `entries.held`: what was decided and is still to do, and what nobody decided on in time. Workspaces take turns. One look at a small index when there is nothing. */
export async function sweepHeld(timeBudgetMs = 10_000): Promise<{ done: number }> {
  const end = Date.now() + timeBudgetMs;
  let done = 0;
  while (Date.now() < end) {
    const due = await queryAsSystem<{ id: string; tenantId: string }>(
      `select id, "tenantId" from (select h.id, h."tenantId", row_number() over (partition by h."tenantId" order by h."expiresAt", h.id) as turn from "HeldContact" h join "Tenant" t on t.id = h."tenantId" and t.status = 'ACTIVE'
         where h."state" = 'WAITING' and h."expiresAt" <= now()) due where turn <= 100 order by turn, id limit 500`);
    let moved = 0;
    for (const { id, tenantId } of due) {
      if (Date.now() >= end) break;
      if (await settleHeld(tenantId, id)) moved++;
    }
    done += moved;
    // Nothing more is due, or another round is at the same ones.
    if (!moved) break;
  }
  return { done };
}

// ---- The daily numbers -------------------------------------------------------------------------------------

export async function entryLimitsOf(tenantId: string): Promise<EntryLimits> {
  const day = await entryDay(tenantId);
  const [saved, used, ownCountry] = await Promise.all([
    queryOne<{ messagesPerDay: number; callsPerDay: number; codeCountries: string[] }>(`select "messagesPerDay", "callsPerDay", "codeCountries" from "PublicEntrySettings" where "tenantId" = $1`, [tenantId]),
    query<{ kind: EntryKind; used: number }>(`select "kind", "used" from "PublicEntryCount" where "tenantId" = $1 and "day" = $2::date`, [tenantId, day]),
    getTenantPhoneCountry(tenantId),
  ]);
  const of = (kind: EntryKind) => used.find((row) => row.kind === kind)?.used ?? 0;
  return { messagesPerDay: saved?.messagesPerDay ?? ENTRY_MESSAGES_A_DAY, callsPerDay: saved?.callsPerDay ?? ENTRY_CALLS_A_DAY, codeCountries: saved?.codeCountries ?? [], ownCountry, used: { MESSAGE: of("MESSAGE"), CALL: of("CALL") } };
}

type Settable = Pick<EntryLimits, "messagesPerDay" | "callsPerDay" | "codeCountries">;
export async function saveEntryLimits(user: AuditWriter & { tenantId: string }, next: Settable): Promise<EntryLimits> {
  const { tenantId } = user, codeCountries = [...new Set(next.codeCountries)].sort();
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    await execute(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`public-entry-settings:${tenantId}`], tx);
    const before = await queryOne<Settable>(`select "messagesPerDay", "callsPerDay", "codeCountries" from "PublicEntrySettings" where "tenantId" = $1`, [tenantId], tx) ?? { messagesPerDay: ENTRY_MESSAGES_A_DAY, callsPerDay: ENTRY_CALLS_A_DAY, codeCountries: [] };
    const after = { messagesPerDay: next.messagesPerDay, callsPerDay: next.callsPerDay, codeCountries };
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    await execute(`insert into "PublicEntrySettings" ("tenantId", "messagesPerDay", "callsPerDay", "codeCountries", "updatedBy", "updatedAt") values ($1, $2, $3, $4::text[], $5, now())
      on conflict ("tenantId") do update set "messagesPerDay" = excluded."messagesPerDay", "callsPerDay" = excluded."callsPerDay", "codeCountries" = excluded."codeCountries", "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
      [tenantId, after.messagesPerDay, after.callsPerDay, codeCountries, user.id], tx);
    await writeAuditRow(user, { action: "UPDATE", entityType: "PUBLIC_ENTRY_SETTINGS", entityId: tenantId, before, after }, tx);
  });
  return entryLimitsOf(tenantId);
}

// ---- The lead's own lines ----------------------------------------------------------------------------------

export type HeldLine = { id: string; kind: EntryKind; state: HeldState; what: string; by: string; source: "FORM" | "PORTAL"; from: string | null; note: string | null; createdAt: Date; expiresAt: Date; decidedAt: Date | null; decidedBy: string | null };
/** For the timeline of a lead or an opportunity: what waits, and what never went out. One that was released shows as the message or call it became. */
export const HELD_LINES_SQL = `h."state" <> 'RELEASED' and not (h."state" = 'WAITING' and h."decidedAt" is not null)`;
export const HELD_LINE_AT = `coalesce(h."decidedAt", h."createdAt")`;
export async function heldLines(tenantId: string, ids: readonly string[]): Promise<HeldLine[]> {
  if (!ids.length) return [];
  const rows = await query<HeldRow & { place: string | null; leadSource: string | null; automation: string | null }>(
    `select h.*, ${PLACE} as place, l.source as "leadSource", a.name as automation from "HeldContact" h left join "Lead" l on l."tenantId" = h."tenantId" and l.id = h."leadId" left join "AutomationV2" a on a."tenantId" = h."tenantId" and a.id = h."payload" ->> 'automationId'
      where h."tenantId" = $1 and h.id = any($2::text[])`, [tenantId, [...ids]]);
  return Promise.all(rows.map(async (row) => ({ id: row.id, kind: row.kind, state: row.state, source: row.source, note: row.note, createdAt: row.createdAt, expiresAt: row.expiresAt, decidedAt: row.decidedAt, decidedBy: row.decidedBy, from: row.place, ...(await wordsOf(tenantId, { what: row.what, payload: row.payload, source: row.leadSource, step: row.automation ? { name: row.automation } : null })) })));
}
