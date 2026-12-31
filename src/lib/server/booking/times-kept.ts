import type { BookingKind } from "@/lib/booking/settings";
import type { PageRow } from "./pages";

// The times of a page as everybody sees them, kept for a few seconds: anybody can ask for them as often as they like.
// Whoever books is always checked against the database, so an old list costs a "just taken" at worst.

type Kept = { tenantId: string; until: number; starts: Promise<number[]> };
const KEEP = 20_000, MOST = 200;
// Next loads a module more than once in one process; the list is one.
const shared = globalThis as { bookingTimesKept?: Map<string, Kept> }, kept = (shared.bookingTimesKept ??= new Map());

export function keptStarts(page: Pick<PageRow, "tenantId" | "id" | "version">, kind: BookingKind, read: () => Promise<number[]>, now = Date.now()): Promise<number[]> {
  const key = `${page.id}:${page.version}:${kind}`, there = kept.get(key);
  if (there && there.until > now) return there.starts;
  const entry: Kept = { tenantId: page.tenantId, until: now + KEEP, starts: read() };
  kept.delete(key); kept.set(key, entry);
  if (kept.size > MOST) kept.delete(kept.keys().next().value!);
  // What failed is asked again.
  entry.starts.catch(() => { if (kept.get(key) === entry) kept.delete(key); });
  return entry.starts;
}
/** Something was booked, moved, cancelled or set in this workspace. */
export function forgetTimes(tenantId: string): void {
  for (const [key, entry] of kept) if (entry.tenantId === tenantId) kept.delete(key);
}
