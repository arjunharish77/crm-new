import { query } from "@/lib/db/query";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { canUseModule } from "@/lib/module-access";
import { applyRecordScopeClause } from "@/lib/server/record-scope";
import type { McpCaller } from "@/lib/server/mcp/access";

/**
 * Decision 4: with contact details hidden from the AI, finding a lead by a number or address the person
 * typed still works. Only a WHOLE number or address matches, and only for someone who may see that field
 * in the CRM: a part of one would let a hidden number be guessed digit by digit.
 */
export function wholeContact(term: string): { phone: string } | { email: string } | null {
  const text = term.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(text)) return { email: text.toLowerCase() };
  if (!/^\+?[\d\s().-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, "");
  return digits.length >= 10 && digits.length <= 15 ? { phone: digits } : null;
}

export async function findLeadsByWholeContact(user: McpCaller["user"], term: string): Promise<Array<{ id: string; name: string | null }>> {
  const contact = wholeContact(term);
  if (!contact || !canUseModule(user as any, "leads", "read")) return [];
  const hidden = fieldPermissionMap(user as any, "leads");
  if (hidden["phone" in contact ? "phone" : "email"] === "hidden") return [];
  const values: unknown[] = [user.tenantId, "phone" in contact ? contact.phone : contact.email];
  const clauses = ['"tenantId" = $1', '"mergedIntoId" is null'];
  // Numbers are stored with their country code; ten digits typed without one still match.
  clauses.push("phone" in contact
    ? `(regexp_replace(coalesce(phone, ''), '\\D', '', 'g') = $2 or (length($2::text) = 10 and regexp_replace(coalesce(phone, ''), '\\D', '', 'g') ~ ('^\\d{1,3}' || $2::text || '$')))`
    : "lower(email) = $2");
  applyRecordScopeClause(clauses, values, user as any, "LEAD", 1);
  const rows = await query<{ id: string; name: string | null }>(`select id, name from "Lead" where ${clauses.join(" and ")} order by "updatedAt" desc limit 8`, values);
  return rows.map((row) => ({ id: row.id, name: hidden.name === "hidden" ? null : row.name }));
}
