import { isIPv6 } from "node:net";
import { checkRateLimit, peekRateLimit } from "@/lib/server/rate-limit";
import { BookingError } from "./errors";
import type { PageRow } from "./pages";

// What keeps one stranger from filling a calendar. Whoever has a link from the CRM isn't counted here: we know who they are.

/** Who is on the other side, as far as an address says: a home has a whole /64 of IPv6, so all of it counts as one. */
export function connectionOf(ip: string): string {
  const plain = ip.split("%")[0];
  if (!isIPv6(plain)) return ip;
  // The browser way of writing it: lower case, no zeros in front, one gap at most.
  const [start, end] = new URL(`http://[${plain}]`).hostname.slice(1, -1).split("::").map((part) => (part ? part.split(":") : []));
  const groups = end ? [...start, ...Array<string>(8 - start.length - end.length).fill("0"), ...end] : start;
  // An IPv4 address written as one of IPv6.
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") return groups.slice(6).flatMap((group) => { const value = parseInt(group, 16); return [value >> 8, value & 255]; }).join(".");
  return `${groups.slice(0, 4).join(":")}::/64`;
}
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
