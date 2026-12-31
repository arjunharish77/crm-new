import type { bookingChoices, listBookings, StaffBooking } from "@/lib/server/booking/staff";
import type { HostSettings, PageShown, pageChoices, readyWays } from "@/lib/server/booking/pages";
import type { BookingKind } from "@/lib/booking/settings";

/** What the server gives, as it arrives: times are text. */
type Sent<T> = T extends Date ? string : T extends Array<infer Item> ? Array<Sent<Item>> : T extends object ? { [Key in keyof T]: Sent<T[Key]> } : T;
export type BookingShown = Sent<StaffBooking>;
export type BookingsAnswer = Sent<Awaited<ReturnType<typeof listBookings>>>;
export type ChoicesAnswer = Sent<Awaited<ReturnType<typeof bookingChoices>>>;
export type TimesAnswer = { slots: Array<{ startsAt: number; userIds: string[] }>; people: Array<{ id: string; name: string }>; minutes: number; zone: string; userId: string | null };
export type { HostSettings, PageShown };
export type Ready = Awaited<ReturnType<typeof readyWays>>;
export type PagesAnswer = { pages: PageShown[] } & Awaited<ReturnType<typeof pageChoices>>;
export type MineAnswer = { page: PageShown | null; host: HostSettings; opportunityTypes: Array<{ id: string; name: string }>; ready: Ready };

export const PAGES_API = "/settings/booking-pages", PAGES_PAGE = "/dashboard/settings/calling/booking-pages";
export const send = (method: "POST" | "PUT", body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });
export const timesPath = (of: { pageId: string; kind: BookingKind } | { bookingId: string }) => `/bookings/times?${new URLSearchParams(of)}`;
