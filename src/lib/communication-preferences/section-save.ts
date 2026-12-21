// MP-01 (Piece 3 UI audit, 21 Dec 2026): Settings › Email preferences has two forms (postal address,
// preference page) over one settings row. The server writes every page field it is sent, so each form's
// body is the last SAVED settings with only that section's edits on top; the page form leaves the postal
// address out (the server then keeps the stored one). Saving one form never saves the other's edits.

export type PreferenceSettings = {
  displayName: string | null; privacyPolicyUrl: string | null; acceptableUseUrl: string | null; supportEmail: string | null;
  supportUrl: string | null; policyVersion: string | null; postalAddress: string | null;
};

export const PREFERENCE_PAGE_FIELDS = ["displayName", "privacyPolicyUrl", "acceptableUseUrl", "supportEmail", "supportUrl"] as const;

export function sectionSaveBody(section: "postal" | "page", saved: PreferenceSettings, edited: PreferenceSettings): Record<string, unknown> {
  if (section === "postal") return { ...saved, postalAddress: edited.postalAddress };
  const { postalAddress: _keep, ...savedPage } = saved;
  const page: Record<string, unknown> = { ...savedPage };
  for (const key of PREFERENCE_PAGE_FIELDS) page[key] = edited[key];
  return page;
}

/** After saving one section: that section takes the stored values, the other keeps its unsaved edits. */
export function afterSectionSave(section: "postal" | "page", current: PreferenceSettings, fresh: PreferenceSettings): PreferenceSettings {
  if (section === "postal") return { ...current, postalAddress: fresh.postalAddress };
  const next = { ...current, policyVersion: fresh.policyVersion };
  for (const key of PREFERENCE_PAGE_FIELDS) next[key] = fresh[key];
  return next;
}
