import { jsonbParam, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { listCustomReportsForTenant } from "@/lib/server/crm";
import { REPORT_KEY, type ReportFavourites } from "@/lib/report-favourites";

// The reports a person has starred, kept with their own preferences so they follow them to every
// device (owner decision, 23 Dec 2026). Standard reports by key, saved ones as "custom:<id>".

type FavouritesUser = { id: string; tenantId: string | null; roleId?: string | null; isPlatformAdmin?: boolean; isTenantAdmin?: boolean };

export const MAX_FAVOURITE_REPORTS = 200;
const SAVED = "custom:";
const where = (user: FavouritesUser) => (user.tenantId ? `id = $1 and "tenantId" = $2` : `id = $1 and "tenantId" is null`);
const params = (user: FavouritesUser) => (user.tenantId ? [user.id, user.tenantId] : [user.id]);
const keysIn = (value: unknown): string[] => (Array.isArray(value) ? [...new Set(value.filter((key): key is string => typeof key === "string" && REPORT_KEY.test(key)))] : []);

// Only saved reports the person can still open are listed, with their names for search.
async function present(user: FavouritesUser, keys: string[]): Promise<ReportFavourites> {
  const ids = new Set(keys.filter((key) => key.startsWith(SAVED)).map((key) => key.slice(SAVED.length)));
  const saved = ids.size ? await listCustomReportsForTenant(user as any).catch(() => []) : [];
  return {
    standard: keys.filter((key) => !key.startsWith(SAVED)),
    saved: saved.filter((report) => ids.has(report.id)).map((report) => ({ id: report.id, name: report.name })),
  };
}

export async function getReportFavouritesForUser(user: FavouritesUser): Promise<ReportFavourites> {
  const row = await queryOne<{ keys: unknown }>(`select preferences -> 'favouriteReports' as keys from "User" where ${where(user)}`, params(user));
  return present(user, keysIn(row?.keys));
}

export async function changeReportFavouritesForUser(user: FavouritesUser, input: { add?: unknown; remove?: unknown } | null): Promise<ReportFavourites> {
  const add = keysIn(input?.add);
  const remove = new Set(keysIn(input?.remove));
  if (!add.length && !remove.size) throw new Error("FAVOURITES_NOTHING_TO_CHANGE");
  const next = await withTransaction({ id: user.id, tenantId: user.tenantId, roleId: user.roleId ?? null }, async (tx) => {
    // The row is locked, so a star added on another device at the same moment isn't lost.
    const row = (await tx.query<{ keys: unknown }>(`select preferences -> 'favouriteReports' as keys from "User" where ${where(user)} for update`, params(user))).rows[0];
    if (!row) throw new Error("USER_NOT_FOUND");
    const keys = [...new Set([...keysIn(row.keys), ...add])].filter((key) => !remove.has(key));
    if (add.length && keys.length > MAX_FAVOURITE_REPORTS) throw new Error("FAVOURITES_LIMIT");
    await tx.query(
      `update "User" set preferences = coalesce(preferences, '{}'::jsonb) || jsonb_build_object('favouriteReports', $${params(user).length + 1}::jsonb) where ${where(user)}`,
      [...params(user), jsonbParam(keys)],
    );
    return keys;
  });
  return present(user, next);
}
