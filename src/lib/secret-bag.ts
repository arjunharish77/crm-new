// Client-safe half of the G5 §3.6 "kept value" protocol for secret bags (see
// src/lib/server/secret-bag-merge.ts). A saved secret is shown as SECRET_BAG_KEPT; a screen sends
// back only the keys the admin typed or changed (or `null` to remove a key), never the marker.
export const SECRET_BAG_KEPT = "********";

export function secretBagChanges(bag: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!bag || typeof bag !== "object" || Array.isArray(bag)) return {};
  return Object.fromEntries(Object.entries(bag).filter(([, value]) => value !== SECRET_BAG_KEPT));
}
