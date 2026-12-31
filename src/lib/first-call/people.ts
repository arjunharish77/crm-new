/** AWAY: Online, but they stopped using the CRM. It is worked out, never saved: whoever comes back is Online again. */
export type PersonState = "FREE" | "AWAY" | "OFFLINE" | "BREAK" | "LIMIT" | "ON_CALL" | "ASKED";
export const STATE_LABELS: Record<PersonState, string> = {
  FREE: "Free", AWAY: "Away", OFFLINE: "Offline", BREAK: "On break", LIMIT: "At their limit or off work", ON_CALL: "On a call", ASKED: "Being asked for another one",
};
export const isAway = (seen: Date | string | null, awayAfter: number, now = new Date()) => awayAfter > 0 && !!seen && now.getTime() - new Date(seen).getTime() > awayAfter * 60_000;
