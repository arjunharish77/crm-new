import { query } from "@/lib/db/query";
import { liveLead } from "@/lib/server/live-lead";

// A lead's phone as digits only, written character for character as the index "Lead_dup_phone_idx"
// (migration 0117) writes it, so a lookup by an incoming number reads that index. Another spelling of
// the same thing ('\D', or coalesce(phone, '')) is not the indexed expression and scans every lead of
// the workspace on each call. A lead without a phone gives NULL here, which matches no number.
export const LEAD_PHONE_DIGITS_SQL = `regexp_replace(phone, '[^0-9]', '', 'g')`;

/**
 * Whose number is it: the one answer for every incoming call and WhatsApp message, as an SQL array of lead ids
 * (`where id = any(${leadIdsWithNumberSql()})`). The live leads that have the number; when none has it, the kept
 * lead of a merged-away one that had it, however many merges later (audit January 2027, release C). A lead that
 * has the number today always comes first. `$1` is the workspace, `$2` the number's digits. Ids only: whoever
 * reads them asks for the lead itself, with the person's own access and hidden fields.
 */
export const leadIdsWithNumberSql = (tenant = "$1", digits = "$2") => `array(
  with recursive own as (
    select id from "Lead" where "tenantId" = ${tenant} and ${liveLead()} and ${LEAD_PHONE_DIGITS_SQL} = ${digits}
  ), merged as (
    select "mergedIntoId" as id, 1 as step from "Lead"
     where "tenantId" = ${tenant} and "deletedAt" is null and "mergedIntoId" is not null and ${LEAD_PHONE_DIGITS_SQL} = ${digits} and not exists (select 1 from own)
    union select l."mergedIntoId", merged.step + 1 from merged join "Lead" l on l."tenantId" = ${tenant} and l.id = merged.id and l."mergedIntoId" is not null where merged.step < 20
  )
  select id from own union select l.id from merged join "Lead" l on l."tenantId" = ${tenant} and l.id = merged.id and ${liveLead("l")})`;

// The one lead this number belongs to, or null when none or several have it (a shared number is
// never guessed at). `e164` is the already-normalised number; only its digits are compared.
export async function findSingleLeadByPhone(tenantId: string, e164: string): Promise<{ id: string; ownerId: string | null } | null> {
  const digits = String(e164 ?? "").replace(/\D/g, "");
  if (digits.length < 7) return null;
  const matches = await query<{ id: string; ownerId: string | null }>(
    `select id, "ownerId" from "Lead" where "tenantId" = $1 and id = any(${leadIdsWithNumberSql()}) order by "updatedAt" desc limit 2`,
    [tenantId, digits],
  );
  return matches.length === 1 ? matches[0] : null;
}
