import { packOf } from "./packs";
import type { PortalSettings } from "./settings";
import type { SiteFact } from "./site-types";

// Fields of the CRM a person sees on their own page (settings, `shownFields`): `lead.custom.<key>`, and those of the
// record the portal makes. Nothing is shown that wasn't chosen. Nothing here reads or writes.

const SHOWN = /^(lead|application|opportunity)\.custom\.(.+)$/;
export type ShownField = PortalSettings["shownFields"][number];
/** Where a chosen field belongs, or null when it isn't one of this kind of portal. */
export function shownFieldOf(packKey: string, field: string): { record: "lead" | "application" | "opportunity"; key: string } | null {
  const [, record, key] = SHOWN.exec(field) ?? [];
  return key && (record === "lead" || record === packOf(packKey).record) ? { record: record as "lead", key } : null;
}
/** A stored value as it travels to the page; null when there is nothing to show. */
export function factOf(label: string, type: string | undefined, value: unknown): SiteFact | null {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length)) return null;
  switch (String(type).toUpperCase()) {
    case "BOOLEAN": case "CHECKBOX": return { label, kind: "YESNO", value: value === true || value === "true" ? "yes" : "no" };
    case "DATE": case "DATETIME": {
      const at = value instanceof Date ? value : new Date(String(value));
      return Number.isNaN(at.getTime()) ? null : { label, kind: String(type).toUpperCase() === "DATE" ? "DAY" : "TIME", value: at.toISOString() };
    }
    default: {
      const text = (Array.isArray(value) ? value.map((one) => String(one)).join(", ") : typeof value === "object" ? "" : String(value)).trim();
      return text ? { label, kind: "TEXT", value: text.slice(0, 2000) } : null;
    }
  }
}
