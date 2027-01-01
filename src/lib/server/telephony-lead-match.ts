import { query } from "@/lib/db/query";
import { liveLead } from "@/lib/server/live-lead";

// A lead's phone as digits only, written character for character as the index "Lead_dup_phone_idx"
// (migration 0117) writes it, so a lookup by an incoming number reads that index. Another spelling of
// the same thing ('\D', or coalesce(phone, '')) is not the indexed expression and scans every lead of
// the workspace on each call. A lead without a phone gives NULL here, which matches no number.
export const LEAD_PHONE_DIGITS_SQL = `regexp_replace(phone, '[^0-9]', '', 'g')`;

// The one live lead that has this number, or null when none or several do (a shared number is
// never guessed at). `e164` is the already-normalised number; only its digits are compared.
export async function findSingleLeadByPhone(tenantId: string, e164: string): Promise<{ id: string; ownerId: string | null } | null> {
  const digits = String(e164 ?? "").replace(/\D/g, "");
  if (digits.length < 7) return null;
  const matches = await query<{ id: string; ownerId: string | null }>(
    `select id, "ownerId" from "Lead" where "tenantId" = $1 and ${liveLead()} and ${LEAD_PHONE_DIGITS_SQL} = $2 order by "updatedAt" desc limit 2`,
    [tenantId, digits],
  );
  return matches.length === 1 ? matches[0] : null;
}
