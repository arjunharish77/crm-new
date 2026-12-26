// A custom field's stored validation rules and dependency (MH-18), read with its definition in the
// same query (no second round trip): two columns for a select from "FieldDefinition". `alias` is
// the alias "FieldDefinition" has in that query. lib/field-rules.ts (ruleFieldsFromRows) reads them.
// Both are null for every field of a workspace that has set none up.
export function fieldRuleColumnsSql(alias: string) {
  return `(select r.config from "FieldValidationRule" r where r."tenantId" = ${alias}."tenantId" and r."fieldDefinitionId" = ${alias}.id and r.type = 'RULES' limit 1) as "ruleConfig",
          (select jsonb_build_object('parentId', d."sourceFieldId", 'optionParents', d.condition -> 'optionParents') from "FieldDependencyRule" d
            where d."tenantId" = ${alias}."tenantId" and d."targetFieldId" = ${alias}.id and d.action = 'FILTER_OPTIONS' limit 1) as "dependency"`;
}
