import { jsonbParam, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { cleanFilterName, cleanSavedFilter, cleanSavedFilters, isSavedFilterList, MAX_SAVED_FILTERS, withImportedFilters, withSavedFilter, type SavedFilter } from "@/lib/saved-filters";

// A person's saved filters, kept with their own preferences like their starred reports
// (server/report-favourites.ts): `preferences.savedFilters.<list>`.

type FilterUser = { id: string; tenantId: string | null; roleId?: string | null };

const where = (user: FilterUser) => (user.tenantId ? `id = $1 and "tenantId" = $2` : `id = $1 and "tenantId" is null`);
const params = (user: FilterUser) => (user.tenantId ? [user.id, user.tenantId] : [user.id]);
const listOf = (value: unknown) => {
  if (!isSavedFilterList(value)) throw new Error("SAVED_FILTER_LIST_UNKNOWN");
  return value;
};

export async function getSavedFiltersForUser(user: FilterUser, list: unknown): Promise<SavedFilter[]> {
  const key = listOf(list);
  const values = params(user);
  const row = await queryOne<{ filters: unknown }>(`select preferences -> 'savedFilters' -> $${values.length + 1}::text as filters from "User" where ${where(user)}`, [...values, key]);
  return cleanSavedFilters(row?.filters);
}

export async function changeSavedFiltersForUser(user: FilterUser, input: { list?: unknown; save?: unknown; remove?: unknown; import?: unknown } | null): Promise<SavedFilter[]> {
  const key = listOf(input?.list);
  const save = input?.save === undefined ? null : cleanSavedFilter(input.save);
  if (input?.save !== undefined && !save) throw new Error("SAVED_FILTER_INVALID");
  const remove = cleanFilterName(input?.remove);
  const imported = cleanSavedFilters(input?.import);
  if (!save && !remove && !imported.length) throw new Error("SAVED_FILTER_NOTHING_TO_CHANGE");
  return withTransaction({ id: user.id, tenantId: user.tenantId, roleId: user.roleId ?? null }, async (tx) => {
    // The row is locked, so a filter saved on another device at the same moment isn't lost.
    const row = (await tx.query<{ filters: Record<string, unknown> | null }>(`select preferences -> 'savedFilters' as filters from "User" where ${where(user)} for update`, params(user))).rows[0];
    if (!row) throw new Error("USER_NOT_FOUND");
    const all = row.filters && typeof row.filters === "object" && !Array.isArray(row.filters) ? row.filters : {};
    const before = cleanSavedFilters(all[key]);
    let next = before;
    if (save) next = withSavedFilter(next, save);
    if (imported.length) next = withImportedFilters(next, imported);
    if (next.length > MAX_SAVED_FILTERS && next.length > before.length) throw new Error("SAVED_FILTER_LIMIT");
    if (remove) next = next.filter((filter) => filter.name !== remove);
    await tx.query(
      `update "User" set preferences = coalesce(preferences, '{}'::jsonb) || jsonb_build_object('savedFilters', $${params(user).length + 1}::jsonb) where ${where(user)}`,
      [...params(user), jsonbParam({ ...all, [key]: next })],
    );
    return next;
  });
}
