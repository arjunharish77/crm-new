// The workspace's lead statuses as picker options, for every builder that picks one (forms,
// CRM placement rules, automations, lists, Smart Views, reports, rule settings). The label is
// shown; the key is what is stored. An archived status is offered only when the config being
// edited already uses it, as "Name (archived)", so a saved choice still shows and can be changed.
// Pure: no React, no fetch.
export type LeadStatusLike = { key: string; label: string; isActive: boolean; order?: number };
export type LeadStatusOption = { value: string; label: string };

/** The key a stored status maps to; the same rule as crm_lead_status_key in the database. */
export function leadStatusKey(value: unknown) {
  return String(value ?? "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
}

// Every string anywhere in a saved config (conditions, workflow nodes, filters, a form's fields).
export function stringsIn(value: unknown, out: Set<string> = new Set(), depth = 0): Set<string> {
  if (value === null || value === undefined || depth > 12) return out;
  if (typeof value === "string") {
    out.add(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) stringsIn(item, out, depth + 1);
    return out;
  }
  if (typeof value === "object") for (const item of Object.values(value as Record<string, unknown>)) stringsIn(item, out, depth + 1);
  return out;
}

const byOrder = (a: LeadStatusLike, b: LeadStatusLike) => (a.order ?? 0) - (b.order ?? 0);

export function leadStatusOptions(statuses: LeadStatusLike[], inUse?: unknown): LeadStatusOption[] {
  const used = stringsIn(inUse);
  const ordered = [...(statuses ?? [])].sort(byOrder);
  return [
    ...ordered.filter((status) => status.isActive).map((status) => ({ value: status.key, label: status.label })),
    ...ordered.filter((status) => !status.isActive && used.has(status.key)).map((status) => ({ value: status.key, label: `${status.label} (archived)` })),
  ];
}

// How a stored status value reads, whatever it is.
export function leadStatusOptionLabel(statuses: LeadStatusLike[], value: string): string {
  const status = (statuses ?? []).find((item) => item.key === value);
  if (!status) return `${value} (not a status in this workspace)`;
  return status.isActive ? status.label : `${status.label} (archived)`;
}
