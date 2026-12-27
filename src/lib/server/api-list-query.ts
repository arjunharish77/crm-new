import { getTenantPhoneCountry } from "@/lib/server/phone";
import { phoneForStorage } from "@/lib/phone";

// What an outside system may ask of the two lists of the API (GET /api/v1/leads and /opportunities).
// Described in api-reference.ts and src/help/articles/connect/api-reference.md; keep the three the same.

type Extra = { sql: string; values: unknown[] };
type Asked = { page: number; limit: number; options: { strictFilters: true; extraWhere: Extra | null; sort: { id: string; desc: boolean } | null } };
export type ListQuery = Asked | { refused: string };

const text = (params: URLSearchParams, name: string) => params.get(name)?.trim() || null;

function list(params: URLSearchParams, conditions: Array<[string, unknown]>): ListQuery {
  const since = text(params, "updatedSince");
  if (since) {
    const at = /^\d{4}-\d{2}-\d{2}(T.+)?$/.test(since) ? new Date(since) : null;
    if (!at || Number.isNaN(at.getTime())) return { refused: "updatedSince must be a date or a time, for example 2026-12-27 or 2026-12-27T10:30:00Z" };
    conditions.push(['"updatedAt" >= ?', at.toISOString()]);
  }
  return {
    page: Number(params.get("page") ?? "1"),
    limit: Number(params.get("limit") ?? "25"),
    options: {
      strictFilters: true,
      extraWhere: conditions.length ? { sql: conditions.map(([sql], index) => sql.replace("?", () => `$${index + 1}`)).join(" and "), values: conditions.map(([, value]) => value) } : null,
      // Oldest change first, so a record that changes while someone reads page after page moves to the end.
      sort: since ? { id: "updatedAt", desc: false } : null,
    },
  };
}

export async function leadListQuery(tenantId: string, params: URLSearchParams): Promise<ListQuery> {
  const conditions: Array<[string, unknown]> = [];
  const [email, phone] = [text(params, "email"), text(params, "phone")];
  if (email) conditions.push(["lower(btrim(email)) = ?", email.toLowerCase()]);
  if (phone) {
    // "+" arrives as a space when the caller didn't encode it.
    const typed = (params.get("phone") ?? "").replace(/^ (?=\d)/, "+");
    let digits: string | undefined;
    try {
      digits = phoneForStorage(typed, await getTenantPhoneCountry(tenantId))?.replace(/\D/g, "");
    } catch {
      // Not a phone number: refused below.
    }
    if (!digits) return { refused: "phone must be a full phone number, for example +911234567890" };
    conditions.push(["regexp_replace(phone, '[^0-9]', '', 'g') = ?", digits]);
  }
  return list(params, conditions);
}

export function opportunityListQuery(params: URLSearchParams): ListQuery {
  const leadId = text(params, "leadId");
  return list(params, leadId ? [['"leadId" = ?', leadId]] : []);
}
