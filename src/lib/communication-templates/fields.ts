import type { VariableSource } from "@/lib/communication-templates/variables";

// Communications P3 WP-3B: the fields a template variable may bind to, by STABLE field ID. Pure.
//
// Standard fields use the ids of the record forms (src/lib/server/metadata.ts: lead_name, opp_title,
// ...). Custom fields use their "FieldDefinition".id, never their key, so a renamed key keeps working.
// Each field names the key the field-permission model uses (Role/PermissionTemplate fieldPermissions,
// src/lib/server/field-permissions.ts), so a field the viewer or sender can't see is never offered
// and never rendered.
//
// Deliberately absent: ids, passwords, tokens, scores, internal notes, and every authentication or
// system value (reset/invite links, OTPs). Those are not fields here, so a business template can't
// reference them (P3_PLAN §6.6).

export type TemplateField = {
  source: VariableSource;
  fieldId: string;
  /** The record key the value is read from and that field permissions are configured on. */
  key: string;
  label: string;
  /** Field permission module, or null for owner/workspace fields (visible with the record). */
  permissionModule: "leads" | "opportunities" | null;
  custom: boolean;
  type: string;
};

export const STANDARD_TEMPLATE_FIELDS: readonly TemplateField[] = [
  { source: "lead", fieldId: "lead_name", key: "name", label: "Lead name", permissionModule: "leads", custom: false, type: "TEXT" },
  { source: "lead", fieldId: "lead_email", key: "email", label: "Lead email", permissionModule: "leads", custom: false, type: "TEXT" },
  { source: "lead", fieldId: "lead_phone", key: "phone", label: "Lead phone", permissionModule: "leads", custom: false, type: "TEXT" },
  { source: "lead", fieldId: "lead_company", key: "company", label: "Company", permissionModule: "leads", custom: false, type: "TEXT" },
  { source: "lead", fieldId: "lead_source", key: "source", label: "Lead source", permissionModule: "leads", custom: false, type: "TEXT" },
  { source: "lead", fieldId: "lead_status", key: "status", label: "Lead status", permissionModule: "leads", custom: false, type: "TEXT" },
  { source: "opportunity", fieldId: "opp_title", key: "title", label: "Opportunity title", permissionModule: "opportunities", custom: false, type: "TEXT" },
  { source: "opportunity", fieldId: "opp_amount", key: "amount", label: "Opportunity amount", permissionModule: "opportunities", custom: false, type: "NUMBER" },
  { source: "opportunity", fieldId: "opp_priority", key: "priority", label: "Opportunity priority", permissionModule: "opportunities", custom: false, type: "TEXT" },
  { source: "opportunity", fieldId: "opp_close", key: "expectedCloseDate", label: "Expected close date", permissionModule: "opportunities", custom: false, type: "DATE" },
  { source: "owner", fieldId: "owner_name", key: "name", label: "Record owner name", permissionModule: null, custom: false, type: "TEXT" },
  { source: "owner", fieldId: "owner_email", key: "email", label: "Record owner email", permissionModule: null, custom: false, type: "TEXT" },
  { source: "tenant", fieldId: "tenant_name", key: "name", label: "Workspace name", permissionModule: null, custom: false, type: "TEXT" },
];

/** Standard field ids are reserved: a custom field id equal to one is ignored. */
const STANDARD_IDS = new Set(STANDARD_TEMPLATE_FIELDS.map((field) => `${field.source}:${field.fieldId}`));

export type CustomFieldDefinition = { id: string; key: string; label: string; type: string };

/** Field types a template may print. Files, JSON and multi-value pickers are not printable as text. */
const PRINTABLE_CUSTOM_TYPES = new Set(["TEXT", "TEXTAREA", "LONG_TEXT", "EMAIL", "PHONE", "URL", "NUMBER", "CURRENCY", "PERCENT", "DECIMAL", "DATE", "DATETIME", "SELECT", "PICKLIST", "DROPDOWN", "BOOLEAN", "CHECKBOX"]);

export function buildTemplateFieldCatalogue(custom: { lead: readonly CustomFieldDefinition[]; opportunity: readonly CustomFieldDefinition[] }): TemplateField[] {
  const fields: TemplateField[] = [...STANDARD_TEMPLATE_FIELDS];
  for (const source of ["lead", "opportunity"] as const) {
    for (const definition of custom[source]) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(definition.id) || STANDARD_IDS.has(`${source}:${definition.id}`)) continue;
      if (!PRINTABLE_CUSTOM_TYPES.has(String(definition.type).toUpperCase())) continue;
      fields.push({
        source,
        fieldId: definition.id,
        key: definition.key,
        label: definition.label,
        permissionModule: source === "lead" ? "leads" : "opportunities",
        custom: true,
        type: String(definition.type).toUpperCase(),
      });
    }
  }
  return fields;
}

export type FieldAccessMap = { leads: Record<string, string>; opportunities: Record<string, string> };

/** Whether a person whose field permissions are `access` may read the field. "hidden" = no. */
export function templateFieldVisible(field: TemplateField, access: FieldAccessMap): boolean {
  if (!field.permissionModule) return true;
  return access[field.permissionModule]?.[field.key] !== "hidden";
}

export function findTemplateField(catalogue: readonly TemplateField[], source: VariableSource, fieldId: string): TemplateField | undefined {
  return catalogue.find((field) => field.source === source && field.fieldId === fieldId);
}
