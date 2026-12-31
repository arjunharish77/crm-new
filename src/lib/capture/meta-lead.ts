// Meta's lead forms: what its webhook says and what a lead looks like when it is read (Meta's documents "Webhooks for
// Leads" and "Retrieving leads", read 31 Dec 2026). No knowledge of the CRM, so that the tests can use it.

export type MetaNews = { leadId: string; formId: string; pageId: string };
type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);
const digits = (value: unknown) => { const text = typeof value === "string" || typeof value === "number" ? String(value) : ""; return /^\d{1,30}$/.test(text) ? text : ""; };

/** Meta's numbers are longer than JavaScript keeps exactly; where they come without quotes they are read as text. */
export const readMetaBody = (raw: string): unknown => { try { return JSON.parse(raw.replace(/("(?:leadgen_id|form_id|page_id|ad_id|adgroup_id|id)"\s*:\s*)(\d{10,30})(?=\s*[,}])/g, '$1"$2"')); } catch { return null; } };

/** The new leads in one message of Meta's; anything else in it is left. */
export function metaNews(body: unknown): MetaNews[] {
  const found = new Map<string, MetaNews>();
  for (const entry of list(object(body).entry).slice(0, 1000)) for (const change of list(entry.changes).slice(0, 1000)) {
    if (change.field !== "leadgen") continue;
    const value = object(change.value), leadId = digits(value.leadgen_id), formId = digits(value.form_id), pageId = digits(value.page_id) || digits(entry.id);
    if (leadId && formId && pageId) found.set(leadId, { leadId, formId, pageId });
  }
  return [...found.values()];
}

export const META_LEAD_FIELDS = "id,created_time,form_id,ad_id,ad_name,adset_name,campaign_id,campaign_name,platform,field_data";
export type MetaLead = { leadId: string; formId: string; createdAt: string | null; values: Record<string, string>; campaign: Record<string, string>; test: boolean };
const text = (value: unknown) => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "");
export function metaLead(json: unknown): MetaLead | null {
  const lead = object(json), leadId = digits(lead.id);
  if (!leadId) return null;
  const values: Record<string, string> = {};
  for (const field of list(lead.field_data).slice(0, 200)) {
    const name = text(field.name).slice(0, 200), value = (Array.isArray(field.values) ? field.values : []).map(text).filter(Boolean).join(", ").slice(0, 5000);
    if (name && value) values[name] = value;
  }
  const campaign: Record<string, string> = {};
  for (const [from, to] of [["campaign_name", "campaign"], ["campaign_id", "campaignId"], ["adset_name", "adSet"], ["ad_name", "ad"], ["platform", "platform"]]) if (text(lead[from])) campaign[to] = text(lead[from]).slice(0, 200);
  // Meta's own test tool fills every field with "<test lead: dummy data for …>".
  return { leadId, formId: digits(lead.form_id), createdAt: text(lead.created_time) || null, values, campaign, test: Object.values(values).some((value) => /^<test lead:/i.test(value)) };
}
