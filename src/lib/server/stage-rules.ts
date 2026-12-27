import { queryOne, type Queryable } from "@/lib/db/query";
import { fieldPermissionMap, type FieldPermissionUser } from "@/lib/field-permission-map";
import { dependentOptions, FieldRuleError, ruleFieldsFromRows, type FieldDependency } from "@/lib/field-rules";
import { listCustomFieldDefinitions, type CustomFieldDefinition } from "@/lib/repositories/custom-field-values-postgres";
import { customKeyOf, matchStageReason, readStageRules, stageFieldMissing, STAGE_STANDARD_FIELDS, type StageRules } from "@/lib/stage-rules";

// Holds people to the rules an admin set on a stage (lib/stage-rules.ts). Used by the CRM's screens, the bulk
// change and AI apps, through updateOpportunityForTenant's `stageRules`. What the CRM moves by itself
// (automations, call outcomes, the voice bot, connected apps, an undo) is not held back: nobody is there to
// fill in a field.

/**
 * A field to fill in before the move. `key` is what the update takes: a column, or a custom field's key.
 * `options`: those that fit what is saved. `dependsOn` only when the field it depends on is asked too.
 */
export type StageField = { key: string; label: string; type: string; custom: boolean; options: unknown[] | null; dependsOn: Pick<FieldDependency, "parentKey" | "optionParents"> | null };
type Stage = { name: string; isClosed: boolean; isWon: boolean; rules: StageRules };
type Deal = { opportunityTypeId: string; customFields?: Record<string, unknown> | null } & Record<string, unknown>;

export async function stageWithRules(tenantId: string, stageId: string, client?: Queryable): Promise<Stage | null> {
  const row = await queryOne<{ name: string; isClosed: boolean; isWon: boolean; rules: unknown }>(
    `select name, "isClosed", "isWon", rules from "StageDefinition" where id = $1 and "tenantId" = $2`, [stageId, tenantId], client);
  return row ? { ...row, rules: readStageRules(row.rules) } : null;
}

type CustomField = ReturnType<typeof ruleFieldsFromRows<CustomFieldDefinition>>[number];

/** The custom fields a stage's rules can ask of opportunities of this type; read only when they ask for one. */
export async function customFieldsForRules(tenantId: string, rules: StageRules, typeId: string, client?: Queryable): Promise<CustomField[]> {
  return rules.required.some(customKeyOf) ? ruleFieldsFromRows(await listCustomFieldDefinitions(tenantId, "OPPORTUNITY", typeId, client)) : [];
}

/**
 * The fields of the stage's rules that this opportunity still lacks. A field this person can't change, or one
 * deleted or switched off since, isn't asked for.
 */
export function missingStageFields(user: FieldPermissionUser, rules: StageRules, custom: CustomField[], deal: Deal): StageField[] {
  if (!rules.required.length) return [];
  const access = fieldPermissionMap(user, "opportunities", deal.opportunityTypeId);
  const mayChange = (key: string) => access[key] !== "hidden" && access[key] !== "readonly";
  const fields = new Map<string, StageField>();
  const askCustom = (key: string) => {
    const field = custom.find((row) => row.key === key);
    if (!field || fields.has(key) || !mayChange(key) || !stageFieldMissing(field.type, deal.customFields?.[key])) return;
    const options = Array.isArray(field.options) ? field.options : null;
    const parent = field.dependsOn;
    // Without the field it depends on, a dropdown has nothing to offer: that one is asked first.
    if (parent && stageFieldMissing("TEXT", deal.customFields?.[parent.parentKey])) askCustom(parent.parentKey);
    const together = !!parent && fields.has(parent.parentKey);
    fields.set(key, {
      key, label: field.label, type: field.type, custom: true,
      options: parent && options && !together ? dependentOptions(options, parent, deal.customFields?.[parent.parentKey]) : options,
      dependsOn: parent && together ? { parentKey: parent.parentKey, optionParents: parent.optionParents } : null,
    });
  };
  for (const name of rules.required) {
    const customKey = customKeyOf(name);
    if (customKey) { askCustom(customKey); continue; }
    const field = STAGE_STANDARD_FIELDS.find((entry) => entry.key === name);
    if (field && mayChange(name) && stageFieldMissing(field.type, deal[name])) fields.set(name, { ...field, custom: false, options: null, dependsOn: null });
  }
  return [...fields.values()];
}

export const needsFirst = (stage: string, missing: StageField[]) => `${stage} needs these first: ${missing.map((field) => field.label).join(", ")}.`;
const needed = (field: StageField) => (/^(CHECKBOX|BOOLEAN)$/i.test(field.type) ? `Tick ${field.label} first.` : `Fill in ${field.label} first.`);

/**
 * Refuses a move that breaks the stage's rules; returns the reason to keep on the stage history. `deal` is the
 * opportunity as it will be saved, so a field sent together with the move counts. `reason` or, for those that
 * send one text only, `note` has to be one of the stage's reasons when it has any.
 */
export async function checkStageMove(user: FieldPermissionUser, tenantId: string, stage: Stage, deal: Deal, given: { reason?: unknown; note?: unknown }, client?: Queryable): Promise<string | null> {
  const { reasons } = stage.rules;
  const reason = matchStageReason(reasons, given.reason) ?? matchStageReason(reasons, given.note);
  const missing = missingStageFields(user, stage.rules, await customFieldsForRules(tenantId, stage.rules, deal.opportunityTypeId, client), deal);
  const errors: Record<string, string> = Object.fromEntries(missing.map((field) => [field.key, needed(field)]));
  if (reasons.length && !reason) errors.stageId = `Choose why it moves to ${stage.name}: ${reasons.join(", ")}.`;
  if (!Object.keys(errors).length) return reason;
  const summary = [missing.length ? needsFirst(stage.name, missing) : "", errors.stageId ?? ""].filter(Boolean).join(" ");
  throw new FieldRuleError(errors, summary);
}

/** What the "move stage" window has to ask this person. Null when the stage isn't one of the opportunity's type. */
export async function stageMoveQuestions(user: FieldPermissionUser & { tenantId: string | null }, deal: Deal, stageId: string): Promise<{ fields: StageField[]; reasons: string[] } | null> {
  const tenantId = String(user.tenantId);
  const own = await queryOne(`select 1 as found from "StageDefinition" where id = $1 and "tenantId" = $2 and "opportunityTypeId" = $3 and "archivedAt" is null`, [stageId, tenantId, deal.opportunityTypeId]);
  const stage = own ? await stageWithRules(tenantId, stageId) : null;
  return stage ? { fields: missingStageFields(user, stage.rules, await customFieldsForRules(tenantId, stage.rules, deal.opportunityTypeId), deal), reasons: stage.rules.reasons } : null;
}
