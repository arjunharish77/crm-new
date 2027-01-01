// What the screen "Held messages and calls" and the server share (audit of January 2027, ATK-03). Client-safe.

export type EntryKind = "MESSAGE" | "CALL";
/** The numbers of a workspace that set none ("PublicEntrySettings", 0237). */
export const ENTRY_MESSAGES_A_DAY = 500, ENTRY_CALLS_A_DAY = 200, MOST_A_DAY = 100_000;
/** What nobody decides on in this time is dropped. */
export const HOLD_HOURS = 72;
export const HELD_CONTACT_HREF = "/dashboard/settings/security/held-contact";

export type HeldState = "WAITING" | "RELEASED" | "DROPPED" | "EXPIRED" | "FAILED";
/** One line of the list. */
export type HeldEntry = {
  id: string; kind: EntryKind;
  /** "Email", "Call by the voice bot Asha". */
  what: string;
  /** "Automation: Welcome". */
  by: string;
  who: string; href: string | null; to: string; text: string | null;
  /** Its message shows a field that is hidden from the admin who reads the list: they can drop it, not release it. */
  isHidden: boolean;
  source: "FORM" | "PORTAL"; sourceId: string | null; from: string;
  createdAt: string; expiresAt: string;
};
export type HeldPlace = { source: "FORM" | "PORTAL"; sourceId: string; name: string; waiting: number };
export type HeldList = { entries: HeldEntry[]; total: number; page: number; pages: number; places: HeldPlace[]; waiting: Record<EntryKind, number>; /** Release or drop "all" means all up to here. */ until: string };
export type EntryLimits = { messagesPerDay: number; callsPerDay: number; codeCountries: string[]; /** The workspace's own country, which always gets codes. */ ownCountry: string; used: Record<EntryKind, number> };
