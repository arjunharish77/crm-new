// Lead Details / Opportunity Details and the Disposition form's read-only context (owner decisions,
// 22 Dec 2026): admins pick, for the whole workspace, which fields the record pages' Details box shows
// (standard fields, calculated facts and existing custom fields, in their order) and which lead and
// opportunity fields the Disposition form shows above Outcome. Client-safe: no server imports.

export type RecordDetailsObject = "LEAD" | "OPPORTUNITY";

export type RecordDetailField = {
  key: string;
  label: string;
  /** Needs data only the record page has (e.g. the lead's open opportunities), so the Disposition form can't show it. */
  pageOnly?: boolean;
};

export const CUSTOM_FIELD_PREFIX = "custom:";
export const MAX_DETAIL_FIELDS = 30;

export const RECORD_DETAIL_FIELDS: Record<RecordDetailsObject, RecordDetailField[]> = {
  LEAD: [
    { key: "score", label: "Score" },
    { key: "lastActivityAt", label: "Last activity" },
    { key: "openValue", label: "Open value", pageOnly: true },
    { key: "company", label: "Company" },
    { key: "source", label: "Source" },
    { key: "createdAt", label: "Created" },
    { key: "status", label: "Status" },
    { key: "owner", label: "Owner" },
    { key: "email", label: "Email" },
    { key: "phone", label: "Phone" },
    { key: "tags", label: "Tags" },
    { key: "updatedAt", label: "Updated" },
  ],
  OPPORTUNITY: [
    { key: "amount", label: "Value" },
    { key: "expectedCloseDate", label: "Close date" },
    { key: "probability", label: "Probability" },
    { key: "score", label: "Score" },
    { key: "priority", label: "Priority" },
    { key: "type", label: "Type" },
    { key: "createdAt", label: "Created" },
    { key: "stage", label: "Stage" },
    { key: "owner", label: "Owner" },
    { key: "email", label: "Email" },
    { key: "phone", label: "Phone" },
    { key: "tags", label: "Tags" },
    { key: "updatedAt", label: "Updated" },
  ],
};

/** What the Details boxes showed before they were configurable (the release changes nothing until an admin does). */
export const DEFAULT_DETAIL_KEYS: Record<RecordDetailsObject, string[]> = {
  LEAD: ["score", "lastActivityAt", "openValue", "company", "source", "createdAt"],
  OPPORTUNITY: ["amount", "expectedCloseDate", "probability", "score", "priority", "type", "createdAt"],
};

export type RecordLayoutSettings = {
  leadDetails: string[];
  opportunityDetails: string[];
  /** Shown read-only above Outcome on the Disposition form; empty until an admin picks some. */
  dispositionLead: string[];
  dispositionOpportunity: string[];
};

export const DEFAULT_RECORD_LAYOUT: RecordLayoutSettings = {
  leadDetails: DEFAULT_DETAIL_KEYS.LEAD,
  opportunityDetails: DEFAULT_DETAIL_KEYS.OPPORTUNITY,
  dispositionLead: [],
  dispositionOpportunity: [],
};

const CUSTOM_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function customFieldKey(key: string) {
  return `${CUSTOM_FIELD_PREFIX}${key}`;
}

/** The custom field key inside a "custom:<key>" entry, or null for a standard field. */
export function customKeyOf(entry: string): string | null {
  return entry.startsWith(CUSTOM_FIELD_PREFIX) ? entry.slice(CUSTOM_FIELD_PREFIX.length) : null;
}

export function standardDetailField(object: RecordDetailsObject, key: string): RecordDetailField | null {
  return RECORD_DETAIL_FIELDS[object].find((field) => field.key === key) ?? null;
}

/**
 * A clean list of field entries: known standard keys (page-only ones only where allowed) and well-formed
 * "custom:<key>" entries, without repeats, at most MAX_DETAIL_FIELDS. Unknown entries are dropped, never kept.
 */
export function normalizeDetailKeys(object: RecordDetailsObject, input: unknown, options: { allowPageOnly: boolean }): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const entry = raw.trim();
    if (!entry || seen.has(entry)) continue;
    const custom = customKeyOf(entry);
    if (custom !== null) {
      if (!CUSTOM_KEY.test(custom)) continue;
    } else {
      const field = standardDetailField(object, entry);
      if (!field || (field.pageOnly && !options.allowPageOnly)) continue;
    }
    seen.add(entry);
    out.push(entry);
    if (out.length >= MAX_DETAIL_FIELDS) break;
  }
  return out;
}

/** Reads the stored settings (any shape) into a complete, valid layout; missing Details lists fall back to the defaults. */
export function readRecordLayout(stored: unknown): RecordLayoutSettings {
  const value = stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  return {
    leadDetails: Array.isArray(value.leadDetails) ? normalizeDetailKeys("LEAD", value.leadDetails, { allowPageOnly: true }) : DEFAULT_DETAIL_KEYS.LEAD,
    opportunityDetails: Array.isArray(value.opportunityDetails) ? normalizeDetailKeys("OPPORTUNITY", value.opportunityDetails, { allowPageOnly: true }) : DEFAULT_DETAIL_KEYS.OPPORTUNITY,
    dispositionLead: normalizeDetailKeys("LEAD", value.dispositionLead, { allowPageOnly: false }),
    dispositionOpportunity: normalizeDetailKeys("OPPORTUNITY", value.dispositionOpportunity, { allowPageOnly: false }),
  };
}

/** Applies a partial update from the settings screens; only the lists it names change. */
export function mergeRecordLayout(current: RecordLayoutSettings, input: unknown): RecordLayoutSettings {
  const patch = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  return {
    leadDetails: "leadDetails" in patch ? normalizeDetailKeys("LEAD", patch.leadDetails, { allowPageOnly: true }) : current.leadDetails,
    opportunityDetails: "opportunityDetails" in patch ? normalizeDetailKeys("OPPORTUNITY", patch.opportunityDetails, { allowPageOnly: true }) : current.opportunityDetails,
    dispositionLead: "dispositionLead" in patch ? normalizeDetailKeys("LEAD", patch.dispositionLead, { allowPageOnly: false }) : current.dispositionLead,
    dispositionOpportunity: "dispositionOpportunity" in patch ? normalizeDetailKeys("OPPORTUNITY", patch.dispositionOpportunity, { allowPageOnly: false }) : current.dispositionOpportunity,
  };
}
