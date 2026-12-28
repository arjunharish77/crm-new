import { query } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { isConnectedCall } from "@/lib/server/reports/calls/definitions";
import { parseDuration, parseRingTime } from "@/lib/server/telephony-call-updates";

// Puts the length and ring time of calls already in the CRM right from a phone system's own list
// (28 Dec 2026: MCUBE had sent lengths that included ringing). Run by scripts/ops/call-times-correction.ts.
// Only those two figures change, and the "Duration:" line of the call's activity that repeats the old
// one: no automation, message, status or person. The figures from before stay on the call, for an undo.

export type CorrectionColumns = { callId: string; duration: string; ring: string };
export type CorrectionRow = { line: number; callId: string; duration: number | null; ring: number | null };
export type CorrectionFile = { rows: CorrectionRow[]; unreadable: Array<{ line: number; why: string }>; columns: string[] };

function cells(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  const endCell = () => { row.push(cell.trim()); cell = ""; };
  const endRow = () => { endCell(); rows.push(row); row = []; };
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (quoted) {
      if (char === '"' && text[at + 1] === '"') { cell += '"'; at += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") endCell();
    else if (char === "\n") endRow();
    else if (char !== "\r") cell += char;
  }
  if (cell || row.length) endRow();
  return rows;
}

const loose = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Reads a CSV file. A line that isn't certain is left out and named, never guessed. */
export function readCorrectionFile(text: string, names: CorrectionColumns): CorrectionFile {
  const [header = [], ...lines] = cells(text.replace(/^\uFEFF/, ""));
  const place = (name: string) => {
    const found = header.flatMap((column, index) => (loose(column) === loose(name) ? [index] : []));
    if (found.length !== 1) throw new Error(`${found.length ? "More than one" : "No"} column named "${name}". The file has: ${header.join(", ") || "nothing"}`);
    return found[0];
  };
  const at = { callId: place(names.callId), duration: place(names.duration), ring: place(names.ring) };
  const unreadable: CorrectionFile["unreadable"] = [];
  const byCall = new Map<string, CorrectionRow | null>();
  lines.forEach((line, index) => {
    const number = index + 2;
    if (line.every((cell) => !cell)) return;
    const callId = line[at.callId] ?? "", durationText = line[at.duration] ?? "", ringText = line[at.ring] ?? "";
    const skip = (why: string) => { unreadable.push({ line: number, why }); };
    if (!callId) return skip("no call ID");
    // What a spreadsheet makes of a long number: the last digits are gone.
    if (/^\d(\.\d+)?e\+\d+$/i.test(callId)) return skip("the call ID was shortened by a spreadsheet; save that column as text");
    const duration = parseDuration(durationText), ring = parseRingTime(ringText);
    if (durationText && duration === null) return skip("the talk time can't be read");
    if (ringText && ring === null) return skip("the ring time can't be read");
    if (duration === null && ring === null) return skip("no talk time and no ring time");
    const earlier = byCall.get(callId);
    if (earlier === null) return skip("the same call ID with different figures");
    if (earlier) {
      if (earlier.duration === duration && earlier.ring === ring) return;
      byCall.set(callId, null);
      unreadable.push({ line: earlier.line, why: "the same call ID with different figures" });
      return skip("the same call ID with different figures");
    }
    byCall.set(callId, { line: number, callId, duration, ring });
  });
  return { rows: [...byCall.values()].filter((row): row is CorrectionRow => !!row), unreadable, columns: header };
}

export type StoredCall = { id: string; callId: string; providerCallId: string | null; status: string; duration: number | null; ringSeconds: number | null; activityId: string | null };
export type CorrectionChange = { id: string; callId: string; activityId: string | null; before: { duration: number | null; ring: number | null }; after: { duration: number | null; ring: number | null } };
export type CorrectionPlan = {
  changes: CorrectionChange[]; same: number; notFound: string[]; unclear: string[]; longer: string[];
  noLongerConnected: number; talkBefore: number; talkAfter: number;
};

/** What the file would change. A call that got longer isn't what removing ringing does, so it is left alone. */
export function planCorrection(rows: CorrectionRow[], calls: StoredCall[], options: { allowLonger?: boolean } = {}): CorrectionPlan {
  const byId = new Map<string, Map<string, StoredCall>>();
  for (const call of calls) for (const key of [call.providerCallId, call.callId]) {
    if (key) byId.set(key, (byId.get(key) ?? new Map()).set(call.id, call));
  }
  const plan: CorrectionPlan = { changes: [], same: 0, notFound: [], unclear: [], longer: [], noLongerConnected: 0, talkBefore: 0, talkAfter: 0 };
  const taken = new Set<string>();
  for (const row of rows) {
    const found = [...(byId.get(row.callId)?.values() ?? [])];
    if (!found.length) { plan.notFound.push(row.callId); continue; }
    if (found.length > 1 || taken.has(found[0].id)) { plan.unclear.push(row.callId); continue; }
    const call = found[0];
    taken.add(call.id);
    const before = { duration: call.duration, ring: call.ringSeconds };
    const after = { duration: row.duration ?? call.duration, ring: row.ring ?? call.ringSeconds };
    if (!options.allowLonger && (after.duration ?? 0) > (before.duration ?? 0)) { plan.longer.push(row.callId); continue; }
    if (after.duration === before.duration && after.ring === before.ring) { plan.same += 1; continue; }
    const wasConnected = isConnectedCall(call), isConnected = isConnectedCall({ status: call.status, duration: after.duration });
    if (wasConnected && !isConnected) plan.noLongerConnected += 1;
    plan.talkBefore += wasConnected ? before.duration ?? 0 : 0;
    plan.talkAfter += isConnected ? after.duration ?? 0 : 0;
    plan.changes.push({ id: call.id, callId: row.callId, activityId: call.activityId, before, after });
  }
  return plan;
}

// Calls through a connected phone system only: Plivo's are talk time already, and a call logged by hand
// or made by a voice bot isn't in anyone's list.
export async function callsForCorrection(tenantId: string, callIds: string[]): Promise<StoredCall[]> {
  const calls: StoredCall[] = [];
  for (let from = 0; from < callIds.length; from += 5_000) {
    calls.push(...await query<StoredCall>(
      `select id::text as id, "callId", "providerCallId", status, duration, "ringSeconds", "activityId"::text as "activityId"
       from "TelephonyCallLog"
       where "tenantId" = $1 and provider not in ('plivo', 'manual') and (metadata ->> 'voiceBotCallId') is null
         and ("providerCallId" = any($2::text[]) or "callId" = any($2::text[]))`,
      [tenantId, callIds.slice(from, from + 5_000)],
    ));
  }
  return [...new Map(calls.map((call) => [call.id, call])).values()];
}

// The activity's note repeats the length in seconds, on a line of its own.
const NOTE = `update "Activity" a set notes = regexp_replace(a.notes, '(^|\\n)Duration: [0-9]+s(?=\\n|$)', '\\1Duration: ' || x.duration || 's')
  from jsonb_to_recordset($2::jsonb) as x("activityId" text, duration int, was int)
  where a.id::text = x."activityId" and a."tenantId" = $1 and x.duration is not null and a.notes ~ ('(^|\\n)Duration: ' || x.was || 's(\\n|$)')`;

/** All of it or nothing. A call that changed since the preview is left alone; returns how many were corrected. */
export async function applyCorrection(tenantId: string, changes: CorrectionChange[]): Promise<number> {
  return withTransaction({ id: "", tenantId }, async (tx) => {
    let corrected = 0;
    for (let from = 0; from < changes.length; from += 1_000) {
      const batch = changes.slice(from, from + 1_000);
      const { rows: done } = await tx.query<{ id: string }>(
        `update "TelephonyCallLog" c set duration = x.duration, "ringSeconds" = x.ring,
                metadata = case when c.metadata ? 'timesBefore' then c.metadata
                                else coalesce(c.metadata, '{}'::jsonb) || jsonb_build_object('timesBefore', jsonb_build_object('duration', c.duration, 'ringSeconds', c."ringSeconds", 'correctedAt', now())) end
         from jsonb_to_recordset($2::jsonb) as x(id uuid, duration int, ring int, "wasDuration" int, "wasRing" int)
         where c.id = x.id and c."tenantId" = $1 and c.duration is not distinct from x."wasDuration" and c."ringSeconds" is not distinct from x."wasRing"
         returning c.id::text as id`,
        [tenantId, JSON.stringify(batch.map((change) => ({ id: change.id, duration: change.after.duration, ring: change.after.ring, wasDuration: change.before.duration, wasRing: change.before.ring })))],
      );
      corrected += done.length;
      const ids = new Set(done.map((row) => row.id));
      await tx.query(NOTE, [tenantId, JSON.stringify(batch.filter((change) => ids.has(change.id) && change.activityId).map((change) => ({ activityId: change.activityId, duration: change.after.duration, was: change.before.duration })))]);
    }
    return corrected;
  });
}

/** Puts back the figures every corrected call had before its first correction. */
export async function undoCorrection(tenantId: string): Promise<number> {
  return withTransaction({ id: "", tenantId }, async (tx) => {
    const { rows: calls } = await tx.query<{ activityId: string | null; duration: number | null; was: number | null }>(
      `with before as (select id, duration from "TelephonyCallLog" where "tenantId" = $1 and metadata ? 'timesBefore' for update)
       update "TelephonyCallLog" c set duration = (c.metadata #>> '{timesBefore,duration}')::int, "ringSeconds" = (c.metadata #>> '{timesBefore,ringSeconds}')::int, metadata = c.metadata - 'timesBefore'
       from before where c.id = before.id returning c."activityId"::text as "activityId", c.duration, before.duration as was`,
      [tenantId],
    );
    await tx.query(NOTE, [tenantId, JSON.stringify(calls.filter((call) => call.activityId))]);
    return calls.length;
  });
}
