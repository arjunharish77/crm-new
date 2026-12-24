// POST /api/leads/duplicate-check: what the workspace's duplicate rules say about a lead being typed.
export type LeadDuplicateCheck = {
  // The lead fields the answer depends on, so the form asks again only when one of them changes.
  fields: string[];
  // The rules that match, as the save names them; `blocks`: the save will be refused.
  rules: Array<{ name: string; blocks: boolean }>;
  // Matching leads this person can open.
  leads: Array<{ id: string; name: string; status: string | null; ownerName: string | null; ownerShown: boolean; same: string }>;
  // A rule matches a lead this person can't open. Nothing else about it is said.
  hiddenMatch: boolean;
};

export const DUPLICATE_DRAFT_FIELDS = ["name", "email", "phone", "company", "source", "status"] as const;
export type LeadDraft = Partial<Record<(typeof DUPLICATE_DRAFT_FIELDS)[number], string | null>>;
