// A lead as Google Ads posts it to a lead form's webhook (Google's document "Lead form webhook", read 31 Dec 2026).
// Client-safe and without any knowledge of the CRM, so that the tests can use it.

export type GoogleLead = { key: string; values: Record<string, string>; externalId: string; campaign: Record<string, string>; test: boolean };
const text = (value: unknown) => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "");
/** The numbers of Google Ads are longer than JavaScript keeps exactly, and are sent without quotes: read as text. */
const exactNumbers = (body: string) => body.replace(/("(?:lead_id|form_id|campaign_id|adgroup_id|creative_id|asset_group_id)"\s*:\s*)(\d{1,30})(?=\s*[,}])/g, '$1"$2"');
/** Google's own names of its fields, in words an admin knows. */
const NAMES: Record<string, string> = {
  FULL_NAME: "Full name", FIRST_NAME: "First name", LAST_NAME: "Last name", EMAIL: "Email", WORK_EMAIL: "Work email", PHONE_NUMBER: "Phone number", WORK_PHONE: "Work phone",
  CITY: "City", REGION: "State", COUNTRY: "Country", POSTAL_CODE: "Postal code", STREET_ADDRESS: "Street address", COMPANY_NAME: "Company name", JOB_TITLE: "Job title",
};

export function googleLead(body: string): GoogleLead | null {
  let json: Record<string, unknown>;
  try { json = JSON.parse(exactNumbers(body)); } catch { return null; }
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const externalId = text(json.lead_id), columns = Array.isArray(json.user_column_data) ? json.user_column_data : null;
  if (!externalId || externalId.length > 200 || !columns) return null;
  const values: Record<string, string> = {};
  for (const item of columns.slice(0, 200)) {
    if (!item || typeof item !== "object") continue;
    const column = item as Record<string, unknown>, id = text(column.column_id), value = text(column.string_value), name = NAMES[id] ?? (text(column.column_name) || id);
    if (name && value) values[name.slice(0, 200)] = value.slice(0, 5000);
  }
  const campaign: Record<string, string> = {};
  for (const [from, to] of [["campaign_id", "campaignId"], ["adgroup_id", "adGroupId"], ["creative_id", "adId"], ["form_id", "formId"], ["gcl_id", "clickId"]]) if (text(json[from])) campaign[to] = text(json[from]).slice(0, 200);
  return { key: text(json.google_key), values, externalId, campaign, test: json.is_test === true || json.is_test === "true" };
}
