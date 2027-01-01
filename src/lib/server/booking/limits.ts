import { checkRateLimit, peekRateLimit } from "@/lib/server/rate-limit";
import { BookingError } from "./errors";
import type { PageRow } from "./pages";

// What keeps one stranger from filling a calendar. Whoever has a link from the CRM isn't counted here: we know who they are.

/** a+1@ and a+2@ are the same inbox. */
export const plainEmail = (address: string) => address.toLowerCase().replace(/\+[^@]*@/, "@");
export const PLAIN_EMAIL_SQL = `regexp_replace(lower(email), '\\+[^@]*@', '@')`;

const newBookings = (page: Pick<PageRow, "id">, ip: string) => [
  // Without an address everybody would count as one.
  ...(ip === "unknown" ? [] : [{ key: `booking-new:from:${ip}`, limit: 5, windowSeconds: 86_400, words: "There were several bookings from your connection today. Please try again tomorrow." }]),
  ...[[30, 3600], [200, 86_400]].map(([limit, windowSeconds]) => ({ key: `booking-new:page-${windowSeconds}:${page.id}`, limit, windowSeconds, words: "This page has had a lot of bookings. Please try again later." })),
];
/** Whether a stranger may book now. It only looks; `countNewBooking` counts, once there is a booking. */
export async function assertMayBook(page: Pick<PageRow, "id">, ip: string): Promise<void> {
  for (const { words, ...limit } of newBookings(page, ip)) {
    const answer = await peekRateLimit(limit);
    if (!answer.allowed) throw new BookingError(words, 429, { code: "TOO_MANY", extra: { retryAfter: answer.resetSeconds } });
  }
}
export async function countNewBooking(page: Pick<PageRow, "id">, ip: string): Promise<void> {
  for (const { key, limit, windowSeconds } of newBookings(page, ip)) await checkRateLimit({ key, limit, windowSeconds });
}
