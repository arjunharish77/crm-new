// Server side of validation rules and dependent dropdowns for custom fields (MH-18, 25 Dec 2026).
// The checks themselves are in lib/field-rules.ts (shared with the browser) and are enforced in one
// place, saveCustomFieldValues (lib/repositories/custom-field-values-postgres.ts). This file holds
// what needs the database or the signed-in user: who is held to the rules, saving an admin's
// settings, and the check a form submission gets before anything is written.
//
// Storage (no migration): "FieldValidationRule" (one row per field, type 'RULES', config = the rules)
// and "FieldDependencyRule" (one row per child field: sourceFieldId = the parent, targetFieldId = the
// child, action 'FILTER_OPTIONS', condition = { optionParents }). Both tables existed, empty, with a
// tenant column, grants and a row-security policy (migration 0103).
import { randomUUID } from "crypto";
import { cleanSource, type ChangeSource, type ChangeSourceKind } from "@/lib/change-source";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { fieldPermissionMap, type FieldPermissionModule, type FieldPermissionUser } from "@/lib/field-permission-map";
import {
  carryOptionRenames, checkRecordValues, cleanFieldRules, cleanOptionParents, fieldRuleKind, FieldRuleSettingsError, isDropdownType, optionNames,
  parentProblem, renameInOptionParents, ruleFieldsFromRows, type FieldRuleMode, type FieldRules, type NewOptions, type RuleField,
} from "@/lib/field-rules";
import { formChoicesMissingParent, formDependentChoices, type FormDependentChoices } from "@/lib/forms/dependent-choices";
import { formFieldTarget } from "@/lib/forms/form-answers";
import type { FormFieldLike } from "@/lib/forms/form-schema";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { fieldRuleColumnsSql } from "@/lib/server/field-rule-columns";

// The CRM's own writers. Rules guard what people and outside systems enter (the forms, inline
// edits, the public API, apps, inbound webhooks, public forms, imports). A write the CRM makes by
// itself is not refused: a broken rule there would stop a running automation or drop a call's
// outcome with nobody at the screen to correct the value. Such a value stays until a person edits
// the field, like any value older than its rule.
const RULE_FREE_WRITERS = new Set<ChangeSourceKind>([
  "AUTOMATION", "JOURNEY", "CAMPAIGN", "TELEPHONY", "MESSAGE_PROVIDER", "VOICE_BOT", "ASSIGNMENT_RULE",
  "WEBSITE_TRACKING", "RETENTION", "DEMO_DATA", "SYSTEM", "SCIM",
]);

// Outside writers that send values with nobody at a form (owner's answer 32, 25 Dec 2026): an
// import, the public API, a connected app, an inbound webhook, an AI app or agent. When one of them changes a parent
// dropdown without its dependent dropdown and the record's stored choice wouldn't belong to the
// new value, the write is refused with the reason; nothing is cleared for them. A person's own
// edits are not held to this: every screen clears the child or sends the pair (the server leaves
// the child as it is for them, as before). A bulk change of one field asks for it itself
// (`holdPairs`), because nobody looks at each record there either.
const PAIR_HELD_WRITERS = new Set<ChangeSourceKind>(["IMPORT", "API_KEY", "APP", "INBOUND_WEBHOOK", "AI_APP", "AI_AGENT"]);

/** How this writer is held to the field rules of a record type (and opportunity / activity type). */
export function fieldRuleModeFor(
  user: FieldPermissionUser & { changeSource?: ChangeSource | null; newOptions?: NewOptions },
  module: FieldPermissionModule,
  typeId?: string | null,
  options: { holdPairs?: boolean } = {},
): FieldRuleMode {
  const kind = cleanSource(user.changeSource)?.kind;
  const permissions = fieldPermissionMap(user, module, typeId);
  const enforce = !kind || !RULE_FREE_WRITERS.has(kind);
  return {
    enforce,
    hiddenKeys: Object.keys(permissions).filter((key) => permissions[key] === "hidden"),
    refuseLeftBehindChoices: enforce && (!!options.holdPairs || (!!kind && PAIR_HELD_WRITERS.has(kind))),
    newOptions: user.newOptions,
  };
}

type FieldRow = { id: string; objectId: string; key: string; label: string; type: string; options: unknown; entityTypeId: string | null };
type DependencyRow = { id: string; sourceFieldId: string; targetFieldId: string; condition: { optionParents?: unknown } | null };

const FIELD_COLUMNS = 'id, "objectId", key, label, type, options, "entityTypeId"';

/** The field as it is now, locked until the transaction ends; null when it doesn't exist (or is deleted). */
export async function lockFieldForRules(tenantId: string, fieldId: string, client: Queryable) {
  return queryOne<FieldRow>(`select ${FIELD_COLUMNS} from "FieldDefinition" where "tenantId" = $1 and id = $2 and "deletedAt" is null for update`, [tenantId, fieldId], client);
}

/** True when a save of a field can change its rules, its dependency, or the option names they refer to. */
export function touchesFieldRules(input: Record<string, unknown>) {
  return input.rules !== undefined || input.dependsOn !== undefined || "options" in input || "type" in input || "fieldType" in input;
}

async function dependenciesOf(tenantId: string, client: Queryable) {
  return query<DependencyRow>(`select id, "sourceFieldId", "targetFieldId", condition from "FieldDependencyRule" where "tenantId" = $1 and action = 'FILTER_OPTIONS'`, [tenantId], client);
}

// The same settings read the same whatever order the database returns their keys in.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

const mapOf = (row: DependencyRow | undefined | null): Record<string, string[]> =>
  row?.condition && typeof row.condition === "object" && row.condition.optionParents && typeof row.condition.optionParents === "object" ? (row.condition.optionParents as Record<string, string[]>) : {};

async function replaceDependency(tenantId: string, childId: string, parentId: string | null, optionParents: Record<string, string[]>, client: Queryable) {
  await execute(`delete from "FieldDependencyRule" where "tenantId" = $1 and "targetFieldId" = $2`, [tenantId, childId], client);
  if (!parentId) return;
  await execute(
    `insert into "FieldDependencyRule" (id, "tenantId", "sourceFieldId", "targetFieldId", condition, action) values ($1, $2, $3, $4, $5::jsonb, 'FILTER_OPTIONS')`,
    [randomUUID(), tenantId, parentId, childId, jsonbParam({ optionParents })],
    client,
  );
}

async function replaceRules(tenantId: string, fieldId: string, rules: FieldRules | null, client: Queryable) {
  await execute(`delete from "FieldValidationRule" where "tenantId" = $1 and "fieldDefinitionId" = $2`, [tenantId, fieldId], client);
  if (!rules) return;
  await execute(`insert into "FieldValidationRule" (id, "tenantId", "fieldDefinitionId", type, config) values ($1, $2, $3, 'RULES', $4::jsonb)`, [randomUUID(), tenantId, fieldId, jsonbParam(rules)], client);
}

/**
 * Brings a field's rules and dependencies in line with a save of the field, inside the caller's
 * transaction (the field row is locked by lockFieldForRules). `before` is the field as it was (null
 * for a new field), `after` as it is saved.
 *
 *   - `input.rules` (an object, or null to remove): checked against the field's type and stored.
 *   - `input.dependsOn` ({ parentId, optionParents }, or null to remove): the parent must be another
 *     dropdown of the same record type that every record with this field has, and no chain of
 *     dependencies may lead back to this field.
 *   - Option names changed in place (same number of lines, a line reworded): the ties follow the new
 *     name, both in this field's own map and in the maps of the fields that depend on it. An option
 *     that is removed takes its own ties with it; a removed option of a parent is left in the
 *     children's maps (their options stay tied to it and are marked in the field window), so nothing
 *     becomes available more widely by accident.
 *   - A type that can no longer carry them (no dropdown any more, text turned into a number) drops them.
 *
 * Throws FieldRuleSettingsError with what to change.
 */
export async function syncFieldRuleSettings(
  user: AuditWriter,
  tenantId: string,
  before: FieldRow | null,
  after: { id: string; type: string; options: unknown },
  input: Record<string, unknown>,
  client: Queryable,
) {
  const field = await queryOne<FieldRow>(`select ${FIELD_COLUMNS} from "FieldDefinition" where "tenantId" = $1 and id = $2`, [tenantId, after.id], client);
  if (!field) return;
  // Not for activities: an activity is not created in one transaction and most are
  // written by the CRM itself (calls, messages), so a refused value could leave half an activity.
  const wantsRules = !!input.rules && typeof input.rules === "object" && Object.values(input.rules as Record<string, unknown>).some((value) => value !== null && value !== undefined && value !== "");
  const wantsParent = !!input.dependsOn && typeof input.dependsOn === "object" && !!(input.dependsOn as { parentId?: unknown }).parentId;
  if (wantsRules || wantsParent) {
    const object = await queryOne<{ name: string }>(`select name from "ObjectDefinition" where "tenantId" = $1 and id = $2`, [tenantId, field.objectId], client);
    if (!["lead", "opportunity", "application"].includes(object?.name ?? "")) throw new FieldRuleSettingsError("Rules and dependent choices can be set for lead, opportunity and application fields only.");
  }
  const options = optionNames(field.options);
  const dropdown = isDropdownType(field.type);
  const renames = before ? carryOptionRenames(optionNames(before.options), options) : {};
  const dependencies = await dependenciesOf(tenantId, client);
  const own = dependencies.find((row) => row.targetFieldId === field.id) ?? null;
  const storedRules = await queryOne<{ config: unknown }>(`select config from "FieldValidationRule" where "tenantId" = $1 and "fieldDefinitionId" = $2 and type = 'RULES' limit 1`, [tenantId, field.id], client);
  const was = { rules: storedRules?.config ?? null, dependsOn: own ? { parentId: own.sourceFieldId, optionParents: mapOf(own) } : null };

  // ---- this field as a parent: reworded options are reworded in its children's maps
  for (const child of dependencies.filter((row) => row.sourceFieldId === field.id)) {
    if (!dropdown) {
      await execute(`delete from "FieldDependencyRule" where "tenantId" = $1 and id = $2`, [tenantId, child.id], client);
    } else if (Object.keys(renames).length) {
      await execute(`update "FieldDependencyRule" set condition = $3::jsonb where "tenantId" = $1 and id = $2`, [tenantId, child.id, jsonbParam({ optionParents: renameInOptionParents(mapOf(child), {}, renames) })], client);
    }
  }

  // ---- this field as a child
  let dependsOn: { parentId: string; optionParents: Record<string, string[]> } | null = was.dependsOn;
  if (input.dependsOn !== undefined) {
    const wanted = input.dependsOn && typeof input.dependsOn === "object" ? (input.dependsOn as { parentId?: unknown; optionParents?: unknown }) : null;
    const parentId = wanted && typeof wanted.parentId === "string" && wanted.parentId ? wanted.parentId : null;
    if (!parentId) {
      dependsOn = null;
    } else {
      const parent = await queryOne<FieldRow>(`select ${FIELD_COLUMNS} from "FieldDefinition" where "tenantId" = $1 and id = $2 and "isCustom" = true and "deletedAt" is null and "isActive" = true`, [tenantId, parentId], client);
      const problem = parentProblem(field, parent);
      if (problem) throw new FieldRuleSettingsError(problem);
      // No way back: following "depends on" from the parent must never reach this field.
      const parentOf = new Map(dependencies.map((row) => [row.targetFieldId, row.sourceFieldId]));
      for (let at: string | undefined = parentId, steps = 0; at; at = parentOf.get(at), steps++) {
        if (at === field.id || steps > 50) throw new FieldRuleSettingsError(`“${parent!.label}” already depends on this field, directly or through another one. Two fields can't depend on each other.`);
      }
      dependsOn = { parentId, optionParents: cleanOptionParents(options, wanted!.optionParents) };
    }
  } else if (own) {
    dependsOn = dropdown ? { parentId: own.sourceFieldId, optionParents: cleanOptionParents(options, renameInOptionParents(mapOf(own), renames, {})) } : null;
  }
  if (canonical(dependsOn) !== canonical(was.dependsOn)) await replaceDependency(tenantId, field.id, dependsOn?.parentId ?? null, dependsOn?.optionParents ?? {}, client);

  // ---- its own rules
  let rules: FieldRules | null;
  if (input.rules !== undefined) {
    const cleaned = cleanFieldRules(field.type, input.rules);
    if (cleaned.problem) throw new FieldRuleSettingsError(cleaned.problem);
    if (wantsRules && !fieldRuleKind(field.type)) throw new FieldRuleSettingsError("This type of field can't have rules. Rules are for text, number and date fields.");
    rules = cleaned.rules;
  } else {
    rules = was.rules ? cleanFieldRules(field.type, was.rules).rules : null;
  }
  if (canonical(rules) !== canonical(was.rules)) await replaceRules(tenantId, field.id, rules, client);

  const now = { rules, dependsOn };
  if (canonical(now) !== canonical(was)) {
    await writeAuditRow(user, { action: "UPDATE", entityType: "FIELD_RULES", entityId: field.id, before: was, after: now, extraMetadata: { fieldKey: field.key, fieldLabel: field.label } }, client);
  }
}

/** A deleted field takes its rules, what it depends on, and what depended on it. */
export async function removeFieldRuleSettings(tenantId: string, fieldId: string, client?: Queryable) {
  await execute(`delete from "FieldValidationRule" where "tenantId" = $1 and "fieldDefinitionId" = $2`, [tenantId, fieldId], client);
  await execute(`delete from "FieldDependencyRule" where "tenantId" = $1 and ("targetFieldId" = $2 or "sourceFieldId" = $2)`, [tenantId, fieldId], client);
}

type FormRuleRow = FieldRow & { object: string; ruleConfig: unknown; dependency: unknown };

// One read: the custom fields (of every opportunity / activity type; a key is one field per record
// type) of the records a form's answers are saved to, with their rules. The caller is in the
// form's workspace already.
async function formRuleRows(tenantId: string, objects: string[], client?: Queryable): Promise<FormRuleRow[]> {
  return (await query<FormRuleRow>(
    `select fd.id, fd."objectId", fd.key, fd.label, fd.type, fd.options, fd."entityTypeId", od.name as object, ${fieldRuleColumnsSql("fd")}
       from "FieldDefinition" fd
       join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
      where fd."tenantId" = $1 and od.name = any($2::text[]) and fd."isCustom" = true and fd."deletedAt" is null and fd."isActive" = true`,
    [tenantId, objects],
    client,
  )) ?? [];
}

// The records a form's answers can be saved to as custom fields ("ObjectDefinition".name).
const FORM_OBJECTS = new Set(["lead", "opportunity", "activity"]);
// The records whose dropdowns can depend on one another (rules are for leads and opportunities only).
const DEPENDENT_FORM_OBJECTS = new Set(["lead", "opportunity"]);

/**
 * The answers of a form submission that break a field rule, as form field id -> message, checked
 * before anything is written so the form can show each message beside its question. A dependent
 * dropdown is judged against the parent's answer on the same form only; a stored value is never
 * looked at (the public form knows no record, and a signed-in fill must not learn a hidden one).
 *
 * `shown` (the ids of the questions shown for these answers) switches on the rule of 26 Dec 2026:
 * a dependent choice whose parent question is on the form, shown and left empty is refused too
 * (formChoicesMissingParent). Public forms and forms filled in inside the CRM both pass it.
 */
export async function formAnswerRuleErrors(
  tenantId: string,
  formFields: Array<{ id: string; label?: string; mapping?: string; sourceModule?: string; module?: string }>,
  valuesById: Record<string, unknown>,
  client?: Queryable,
  shown?: { has(id: string): boolean } | null,
): Promise<Record<string, string>> {
  const answered: Record<string, Array<{ fieldId: string; key: string; value: unknown }>> = {};
  for (const field of formFields) {
    if (!Object.prototype.hasOwnProperty.call(valuesById, field.id)) continue;
    const target = formFieldTarget(field);
    if (!target || !FORM_OBJECTS.has(target.module)) continue;
    (answered[target.module] ??= []).push({ fieldId: field.id, key: target.key, value: valuesById[field.id] });
  }
  const errors: Record<string, string> = {};
  if (!Object.keys(answered).length) return errors;
  // A public submission has no signed-in person, so nothing has entered the form's workspace yet:
  // these reads do, or workspace isolation would show them no fields and no rules.
  const ambient = getTenantContext();
  const inWorkspace = <T>(read: () => Promise<T>) =>
    client || ambient?.tenantId === tenantId ? read() : runWithTenantContext({ tenantId, userId: null, roleId: null, requestId: ambient?.requestId ?? null }, read);
  const rows = await inWorkspace(() => formRuleRows(tenantId, Object.keys(answered), client));
  const dependent: Record<string, RuleField[]> = {};
  for (const [module, answers] of Object.entries(answered)) {
    const definitions = rows.filter((row) => row.object === module);
    if (!definitions.some((definition) => definition.ruleConfig || definition.dependency)) continue;
    const fields = ruleFieldsFromRows(definitions);
    if (DEPENDENT_FORM_OBJECTS.has(module) && fields.some((field) => field.dependsOn)) dependent[module] = fields;
    const next = Object.fromEntries(answers.map((answer) => [answer.key, answer.value]));
    const dated = fields.some((field) => field.rules?.date && field.key in next);
    const broken = checkRecordValues({ fields, next, current: {}, parentsFromWriteOnly: true, now: new Date(), timeZone: dated ? await inWorkspace(() => getTenantTimeZone(tenantId, client)) : undefined });
    for (const answer of answers) if (broken[answer.key]) errors[answer.fieldId] = broken[answer.key];
  }
  // A dependent choice without its parent's answer, when the parent's question is there to answer.
  // A question already refused above keeps that message.
  if (shown && Object.keys(dependent).length) {
    const alone = formChoicesMissingParent(formFields as FormFieldLike[], dependent, shown, valuesById);
    for (const [fieldId, message] of Object.entries(alone)) errors[fieldId] ??= message;
  }
  return errors;
}

/**
 * What a published form's browser needs to filter its dependent dropdowns the way the CRM's own
 * forms do (owner's answer 31): for each dropdown question that depends on another question of the
 * same form, which of its listed options belong to which of the parent's listed values. Nothing
 * that the form doesn't already show is included (see lib/forms/dependent-choices.ts). {} for a
 * form without such a pair, which is every form of a workspace that has set no dependency up.
 * One read, and none for a form that can't hold a pair.
 */
export async function publicFormDependentChoices(
  tenantId: string,
  formFields: Array<{ id: string; label?: string; type?: string; mapping?: string; sourceModule?: string; module?: string; [key: string]: unknown }>,
  client?: Queryable,
): Promise<FormDependentChoices> {
  const fields = (Array.isArray(formFields) ? formFields : []).filter((field) => field && typeof field.id === "string");
  const perObject = new Map<string, number>();
  for (const field of fields) {
    const target = formFieldTarget(field);
    if (target && DEPENDENT_FORM_OBJECTS.has(target.module)) perObject.set(target.module, (perObject.get(target.module) ?? 0) + 1);
  }
  // A pair needs two questions saved to the same record.
  const objects = [...perObject].filter(([, count]) => count >= 2).map(([name]) => name);
  if (!objects.length) return {};
  // As in formAnswerRuleErrors: a visitor has no workspace of their own, the form's is entered here.
  const ambient = getTenantContext();
  const read = () => formRuleRows(tenantId, objects, client);
  const rows = client || ambient?.tenantId === tenantId ? await read() : await runWithTenantContext({ tenantId, userId: null, roleId: null, requestId: ambient?.requestId ?? null }, read);
  if (!rows.some((row) => row.dependency)) return {};
  const definitions: Record<string, RuleField[]> = {};
  for (const name of objects) definitions[name] = ruleFieldsFromRows(rows.filter((row) => row.object === name));
  return formDependentChoices(fields as FormFieldLike[], definitions);
}
