import type { Queryable } from "@/lib/db/query";
import { execute } from "@/lib/db/query";

// A lead that is deleted or erased mustn't come back by itself: Meta gives its leads for days, and the hourly look for
// missed ones would find it again. Of what an ad's form sent, only the sender's own number stays, marked as gone, until
// the daily clean-up takes it. An agency that sends somebody again means it, so nothing stays of those.

const ONCE_ONLY = `"sourceId" is not null and "externalId" is not null and way in ('META', 'GOOGLE_ADS')`;
const EMPTIED = `status = 'GONE', origin = null, reason = null, "leadId" = null, "leadResult" = null, "leadActivityId" = null, "leadFields" = null, "opportunityId" = null, "opportunityTypeId" = null,
  "opportunityResult" = null, "opportunityActivityId" = null, "opportunityFields" = null, campaign = null, payload = null, "personKeys" = '{}', "uploadId" = null, "rowNumber" = null, "nextAttemptAt" = null, "leaseUntil" = null, "finishedAt" = now()`;

/** For the leads about to be deleted, in the same transaction. The other rows go with the lead. */
export const markCapturesOfLeads = (tx: Queryable, leadIds: string[]) => execute(`update "CaptureEvent" set ${EMPTIED} where "leadId" = any($1::text[]) and ${ONCE_ONLY}`, [leadIds], tx);
/** Everything a condition finds goes; `where` names no alias. Returns how many. */
export async function eraseCaptures(where: string, values: unknown[]): Promise<number> {
  const marked = await execute(`update "CaptureEvent" set ${EMPTIED} where ${where} and ${ONCE_ONLY}`, values);
  return marked + (await execute(`delete from "CaptureEvent" where ${where}`, values));
}

type Row = Record<string, unknown>;
/** Before a lead's rows are put back: its marks make room for them. A number that has come in again since stays with the newer one. */
export async function makeRoomForCaptures(tx: Queryable, rows: Row[]): Promise<void> {
  if (!rows.length) return;
  await tx.query(`delete from "CaptureEvent" where id = any($1::text[]) and status = 'GONE'`, [rows.map((row) => row.id)]);
  const { rows: taken } = await tx.query<{ sourceId: string; externalId: string }>(`select "sourceId", "externalId" from "CaptureEvent" where "sourceId" = any($1::text[]) and "externalId" = any($2::text[]) and not id = any($3::text[])`,
    [rows.map((row) => row.sourceId), rows.map((row) => row.externalId), rows.map((row) => row.id)]);
  for (const row of rows) if (taken.some((item) => item.sourceId === row.sourceId && item.externalId === row.externalId)) row.externalId = null;
}
