import { query } from "@/lib/db/query";

// The one live lead that has this number, or null when none or several do (a shared number is
// never guessed at). `e164` is the already-normalised number; only its digits are compared.
export async function findSingleLeadByPhone(tenantId: string, e164: string): Promise<{ id: string; ownerId: string | null } | null> {
  const digits = String(e164 ?? "").replace(/\D/g, "");
  if (digits.length < 7) return null;
  const matches = await query<{ id: string; ownerId: string | null }>(
    `select id, "ownerId" from "Lead" where "tenantId" = $1 and "deletedAt" is null and regexp_replace(coalesce(phone, ''), '\\D', '', 'g') = $2 order by "updatedAt" desc limit 2`,
    [tenantId, digits],
  );
  return matches.length === 1 ? matches[0] : null;
}
