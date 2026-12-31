import type { EndReason, FirstCallStart, How } from "./rules";
import type { PersonState } from "./people";

// What the screens get of a first call. Client-safe: types and words only.

export type FirstCallStatus = "WAITING" | "OFFERING" | "RINGING" | "BOT" | "CALLING" | "ENDED";
export type OfferKind = "TURN" | "ALL" | "RING" | "GIVEN";
export type Named = { id: string; name: string };
export type FirstCallView = {
  id: string; start: FirstCallStart; how: How; status: FirstCallStatus; ruleName: string;
  person: { name: string; source: string | null; about: string | null };
  /** Shown to those who can open the lead, and to whoever has the call. */
  phone: string | null; phoneHidden: boolean;
  /** Null for a lead or an opportunity this person can't open. */
  leadId: string | null; opportunityId: string | null;
  owner: Named | null; taken: Named | null; takenAt: string | null;
  tryNo: number; tries: number; nextAt: string | null; openSince: string; createdAt: string; firstTakenAt: string | null; endedAt: string | null; endReason: EndReason | null; endNote: string | null;
  asked: Array<Named & { kind: OfferKind; expiresAt: string | null }>;
  /** What the voice bot heard. */
  notes: string | null;
  /** The call in the phone system, for whoever has it. */
  callLogId: string | null;
  /** They, or whoever looks after them, may say how the call went. */
  mayReport: boolean;
  mine: { offerId: string; kind: OfferKind; expiresAt: string | null } | null;
  canManage: boolean; canStop: boolean;
};
export const LIST_VIEWS = ["NOW", "LATER", "ENDED"] as const;
export type ListView = (typeof LIST_VIEWS)[number];
export type FirstCallList = { calls: FirstCallView[]; counts: Record<ListView, number>; page: number; pageSize: number; now: string; teams: Named[]; manages: boolean };
export type Candidate = Named & { state: PersonState; isOwner: boolean };
export type OfferView = { id: string; person: Named; kind: OfferKind; status: "OPEN" | "TAKEN" | "DECLINED" | "MISSED" | "GONE"; tryNo: number; offeredAt: string; answeredAt: string | null; seen: boolean; givenBy: string | null };
export type FirstCallDetail = { call: FirstCallView; offers: OfferView[]; people: Candidate[] };
export type AcceptedCall = { firstCallId: string; leadId: string; opportunityId: string | null; callLogId: string | null; byHand: boolean; name: string; phone: string | null; phoneHidden: boolean; canOpen: boolean };
