// What the data privacy request screen and its API share.

/** More leads than this with one address is a stand-in someone typed, not one person. */
export const PRIVACY_MAX_LEADS = 100;

/** The reason on a "don't contact" entry that a deletion keeps. Shown in the lists, so words. */
export const PRIVACY_DO_NOT_CONTACT_REASON = "Privacy request";

export type PrivacyLeadState = "ACTIVE" | "MERGED" | "RECYCLE_BIN";

/** One lead a request would cover. `closed`: outside the person's record access, so it is counted but not described. */
export type PrivacyLead = {
  id: string;
  state: PrivacyLeadState;
  /** Merged into a lead with another email, which the request doesn't cover. */
  mergedElsewhere: boolean;
  closed: boolean;
  name: string | null;
  email: string | null;
  createdAt: string | null;
  ownerName: string | null;
  opportunities: number | null;
};

export type PrivacyRequestResult = {
  status: "COMPLETED" | "PARTIAL" | "FAILED";
  requestId: string | null;
  /** A deletion's result for each lead; empty for an export. */
  leads: Array<{ id: string; requestId: string | null; status: "COMPLETED" | "PARTIAL" | "FAILED"; reason: string | null }>;
};
