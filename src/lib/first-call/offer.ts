import type { FirstCallView } from "./view";

// Client-safe pieces of the offer window.

/** Something changed in the first calls of this browser's person: the open list looks again. */
export const FIRST_CALLS_CHANGED = "crm:first-calls-changed";
export const isFirstCallOffer = (notice: { data?: { type?: unknown } | null }) => notice.data?.type === "FIRST_CALL";

export function offerTitle(call: Pick<FirstCallView, "start" | "tryNo" | "mine">): string {
  if (call.mine?.kind === "RING") return "Your phone is ringing";
  if (call.start === "BOOKED") return "Your booked call starts now";
  if (call.mine?.kind === "GIVEN") return "You were given this lead to call";
  if (call.tryNo > 0) return "A lead to call again";
  return call.start === "MISSED_CALL" ? "Call back: they rang us" : call.start === "REPEAT" ? "A lead came in again" : "New lead to call";
}

/** What is left of a countdown, in seconds. `skew`: how far this computer's clock is ahead of the server's. */
export const secondsLeft = (expiresAt: string | null, now: number, skew = 0) => (expiresAt ? Math.max(0, Math.ceil((Date.parse(expiresAt) - (now - skew)) / 1000)) : null);
export const clockText = (seconds: number) => (seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`);

/** How long somebody waits already: "40 s", "12 min", "3 h 5 min", "2 days". */
export function waitText(since: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1000)), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (seconds < 60) return `${seconds} s`;
  if (minutes < 60) return `${minutes} min`;
  if (hours < 24) return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
  return `${days} day${days === 1 ? "" : "s"}`;
}
