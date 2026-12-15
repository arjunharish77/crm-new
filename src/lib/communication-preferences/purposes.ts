// Communications P2 WP-H (P2_PLAN §7.4; spec §11; owner decision P2 Q8): consent purposes.
// Pure data and validation, no database or crypto imports, so the eligibility check, the admin
// routes, the preference page and the tests all share one definition.
//
// Owner decision 14 Dec 2026 (do-not-contact flags) SUPERSEDES Q8 for sending: purposes no longer decide who
// can be emailed (the lead's Do not Email flag and the suppression list do; eligibility.ts). Purposes stay as
// labels on messages, links and reports; the purposes admin is no longer shown in Settings.
//
// Q8 as originally built (product default, not a legal determination):
//   TRANSACTIONAL and BUSINESS purposes run on an opt-out basis (allowed unless the person opted out);
//   MARKETING needs recorded consent (OPT_IN) unless a Tenant Admin switches the purpose to opt-out
//   with an audited lawful-basis statement; hard bounces and complaints always suppress (eligibility.ts).

export const PURPOSE_CATEGORIES = ["TRANSACTIONAL", "BUSINESS", "MARKETING"] as const;
export type PurposeCategory = (typeof PURPOSE_CATEGORIES)[number];

export const CONSENT_MODES = ["OPT_OUT", "OPT_IN"] as const;
export type ConsentMode = (typeof CONSENT_MODES)[number];

export const LAWFUL_BASES = ["CONSENT", "CONTRACT", "LEGITIMATE_INTEREST", "LEGAL_OBLIGATION"] as const;
export type LawfulBasis = (typeof LAWFUL_BASES)[number];

export const PREFERENCE_CHANNELS = ["EMAIL", "WHATSAPP", "SMS"] as const;
export type PreferenceChannel = (typeof PREFERENCE_CHANNELS)[number];

export const PURPOSE_KEY_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;
export const LAWFUL_BASIS_STATEMENT_MIN = 20;
export const LAWFUL_BASIS_STATEMENT_MAX = 2000;

export type ConsentPurpose = {
  key: string;
  label: string;
  description: string | null;
  category: PurposeCategory;
  consentMode: ConsentMode;
  lawfulBasis: LawfulBasis | null;
  isActive: boolean;
  isDefault: boolean;
  sortOrder: number;
};

/** The Q8 default consent mode for a category. */
export function defaultConsentMode(category: PurposeCategory): ConsentMode {
  return category === "MARKETING" ? "OPT_IN" : "OPT_OUT";
}

/**
 * The starter set every workspace gets (owner input I5, 2026-12-14: these five; each workspace can rename,
 * deactivate or add purposes). Migration 0181 seeds the same rows for existing workspaces; a
 * workspace created later gets them on first use (comm-preferences.ts ensureDefaultPurposes).
 */
export const DEFAULT_PURPOSES: readonly ConsentPurpose[] = Object.freeze([
  { key: "transactional", label: "Account and service messages", description: "Confirmations, receipts and messages about something you asked for.", category: "TRANSACTIONAL", consentMode: "OPT_OUT", lawfulBasis: null, isActive: true, isDefault: true, sortOrder: 10 },
  { key: "business_updates", label: "Updates about your enquiry", description: "Follow-ups from our team about your enquiry or application.", category: "BUSINESS", consentMode: "OPT_OUT", lawfulBasis: null, isActive: true, isDefault: true, sortOrder: 20 },
  { key: "newsletter", label: "News and offers", description: "Newsletters, programme news and offers.", category: "MARKETING", consentMode: "OPT_IN", lawfulBasis: null, isActive: true, isDefault: true, sortOrder: 30 },
  { key: "events", label: "Events and webinars", description: "Invitations to events, webinars and open days.", category: "MARKETING", consentMode: "OPT_IN", lawfulBasis: null, isActive: true, isDefault: true, sortOrder: 40 },
  { key: "admissions_offers", label: "Admissions and offers", description: "Admission openings, scholarships and course offers.", category: "MARKETING", consentMode: "OPT_IN", lawfulBasis: null, isActive: true, isDefault: true, sortOrder: 50 },
] satisfies ConsentPurpose[]);

/** Stored purposes plus any default the workspace has no row for yet, sorted for display. */
export function effectivePurposes(rows: readonly ConsentPurpose[]): ConsentPurpose[] {
  const byKey = new Map(rows.map(row => [row.key, row]));
  for (const purpose of DEFAULT_PURPOSES) if (!byKey.has(purpose.key)) byKey.set(purpose.key, purpose);
  return [...byKey.values()].sort((a, b) => a.sortOrder - b.sortOrder || a.key.localeCompare(b.key));
}

export function isPurposeCategory(value: unknown): value is PurposeCategory {
  return typeof value === "string" && (PURPOSE_CATEGORIES as readonly string[]).includes(value);
}
export function isConsentMode(value: unknown): value is ConsentMode {
  return typeof value === "string" && (CONSENT_MODES as readonly string[]).includes(value);
}
export function isLawfulBasis(value: unknown): value is LawfulBasis {
  return typeof value === "string" && (LAWFUL_BASES as readonly string[]).includes(value);
}
export function isPreferenceChannel(value: unknown): value is PreferenceChannel {
  return typeof value === "string" && (PREFERENCE_CHANNELS as readonly string[]).includes(value);
}

export type PurposeInputError = "PURPOSE_KEY_INVALID" | "PURPOSE_LABEL_INVALID" | "PURPOSE_DESCRIPTION_INVALID" | "PURPOSE_CATEGORY_INVALID" | "PURPOSE_SORT_INVALID";

const clean = (value: unknown) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim() : "");

/** A new custom purpose. Its consent mode is always the Q8 default; changing it is a basis change. */
export function validateNewPurpose(input: { key?: unknown; label?: unknown; description?: unknown; category?: unknown; sortOrder?: unknown }):
  | { ok: true; value: Pick<ConsentPurpose, "key" | "label" | "description" | "category" | "consentMode" | "sortOrder"> }
  | { ok: false; code: PurposeInputError } {
  const key = typeof input.key === "string" ? input.key.trim() : "";
  if (!PURPOSE_KEY_PATTERN.test(key)) return { ok: false, code: "PURPOSE_KEY_INVALID" };
  if (!isPurposeCategory(input.category)) return { ok: false, code: "PURPOSE_CATEGORY_INVALID" };
  const label = clean(input.label);
  if (!label || label.length > 80) return { ok: false, code: "PURPOSE_LABEL_INVALID" };
  const description = clean(input.description);
  if (description.length > 300) return { ok: false, code: "PURPOSE_DESCRIPTION_INVALID" };
  const sortOrder = input.sortOrder === undefined || input.sortOrder === null || input.sortOrder === "" ? 100 : Number(input.sortOrder);
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 10000) return { ok: false, code: "PURPOSE_SORT_INVALID" };
  return { ok: true, value: { key, label, description: description || null, category: input.category, consentMode: defaultConsentMode(input.category), sortOrder } };
}

/** Label, description, active flag and order of an existing purpose (never its key or category). */
export function validatePurposePatch(input: { label?: unknown; description?: unknown; isActive?: unknown; sortOrder?: unknown }):
  | { ok: true; value: Partial<Pick<ConsentPurpose, "label" | "description" | "isActive" | "sortOrder">> }
  | { ok: false; code: PurposeInputError | "PURPOSE_ACTIVE_INVALID" } {
  const value: Partial<Pick<ConsentPurpose, "label" | "description" | "isActive" | "sortOrder">> = {};
  if (input.label !== undefined) {
    const label = clean(input.label);
    if (!label || label.length > 80) return { ok: false, code: "PURPOSE_LABEL_INVALID" };
    value.label = label;
  }
  if (input.description !== undefined) {
    const description = clean(input.description);
    if (description.length > 300) return { ok: false, code: "PURPOSE_DESCRIPTION_INVALID" };
    value.description = description || null;
  }
  if (input.isActive !== undefined) {
    if (typeof input.isActive !== "boolean") return { ok: false, code: "PURPOSE_ACTIVE_INVALID" };
    value.isActive = input.isActive;
  }
  if (input.sortOrder !== undefined) {
    const sortOrder = Number(input.sortOrder);
    if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 10000) return { ok: false, code: "PURPOSE_SORT_INVALID" };
    value.sortOrder = sortOrder;
  }
  return { ok: true, value };
}

export type BasisChangeError = "BASIS_MODE_INVALID" | "BASIS_UNCHANGED" | "LAWFUL_BASIS_REQUIRED" | "LAWFUL_BASIS_STATEMENT_REQUIRED";

/**
 * A consent-mode change for one purpose. Every change needs a reason (stored append-only). Moving a
 * MARKETING purpose to opt-out (Q8's exception) additionally needs a lawful basis other than CONSENT.
 * Moving any purpose to opt-in (stricter) is always allowed. Returns what to store on the purpose row.
 */
export function validateBasisChange(
  purpose: Pick<ConsentPurpose, "category" | "consentMode">,
  input: { consentMode?: unknown; lawfulBasis?: unknown; statement?: unknown },
):
  | { ok: true; value: { consentMode: ConsentMode; lawfulBasis: LawfulBasis | null; statement: string; keepStatementOnPurpose: boolean } }
  | { ok: false; code: BasisChangeError } {
  if (!isConsentMode(input.consentMode)) return { ok: false, code: "BASIS_MODE_INVALID" };
  const statement = clean(input.statement);
  if (statement.length < LAWFUL_BASIS_STATEMENT_MIN || statement.length > LAWFUL_BASIS_STATEMENT_MAX) return { ok: false, code: "LAWFUL_BASIS_STATEMENT_REQUIRED" };
  const lawfulBasis = input.lawfulBasis === undefined || input.lawfulBasis === null || input.lawfulBasis === "" ? null : input.lawfulBasis;
  if (lawfulBasis !== null && !isLawfulBasis(lawfulBasis)) return { ok: false, code: "LAWFUL_BASIS_REQUIRED" };
  if (input.consentMode === purpose.consentMode) return { ok: false, code: "BASIS_UNCHANGED" };
  const marketingOptOut = purpose.category === "MARKETING" && input.consentMode === "OPT_OUT";
  if (marketingOptOut && (lawfulBasis === null || lawfulBasis === "CONSENT")) return { ok: false, code: "LAWFUL_BASIS_REQUIRED" };
  return { ok: true, value: { consentMode: input.consentMode, lawfulBasis: marketingOptOut ? (lawfulBasis as LawfulBasis) : (lawfulBasis as LawfulBasis | null), statement, keepStatementOnPurpose: marketingOptOut } };
}
