import { z } from "zod";
import { DESIGN_OPERATORS, DESIGN_RECORD_LABEL, DESIGN_RECORDS, type DesignConditions, type ReportDesign } from "@/lib/designed-report";
import { query } from "@/lib/db/query";
import { leadStatusKey } from "@/lib/repositories/lead-statuses-postgres";
import { checkDesign, measureType } from "@/lib/server/designed-reports/check";
import { fieldCatalog } from "@/lib/server/designed-reports/fields";
import { nameLists } from "@/lib/server/designed-reports/names";
import { DesignProblemError } from "@/lib/server/designed-reports/problem";
import { TargetError } from "@/lib/server/targets/errors";
import { hasOwnerHistory, TARGET_METRICS, targetMetric, type CustomDefinition, type ReadyDefinition, type TargetDefinition } from "@/lib/targets";

// What a target counts, checked before it is saved: every status, stage, type and field must exist here.

const ids = z.array(z.string().min(1).max(100)).min(1).max(50);
const fieldKey = z.string().regex(/^(?:customFields\.)?[A-Za-z][A-Za-z0-9_-]{0,79}$/);
const scalar = z.union([z.string().max(200), z.number(), z.boolean()]);
const condition = z.strictObject({ field: fieldKey, operator: z.enum(DESIGN_OPERATORS), value: z.union([scalar, z.array(scalar).min(1).max(50)]).optional() });
const credit = z.enum(["THEN", "NOW"]).default("THEN");

export const targetDefinitionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("READY"), metric: z.enum(TARGET_METRICS.map((item) => item.key) as [string, ...string[]]), credit,
    statuses: ids.optional(), stageIds: ids.optional(), opportunityTypeId: z.string().min(1).max(100).optional(), outcomeIds: ids.optional(), mustStay: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("CUSTOM"), records: z.enum(DESIGN_RECORDS), date: fieldKey,
    conditions: z.array(z.union([condition, z.strictObject({ anyOf: z.array(condition).min(2).max(10) })])).max(12).default([]),
    of: z.enum(["count", "sum"]), field: fieldKey.optional(), unit: z.enum(["count", "money", "minutes", "number"]).optional(), credit,
  }),
]);

const known = async (tenantId: string, table: "StageDefinition" | "OpportunityType" | "DispositionOutcome", wanted: string[]) => {
  const rows = await query<{ id: string }>(`select id::text as id from "${table}" where "tenantId" = $1 and id::text = any($2::text[])`, [tenantId, wanted]);
  return rows.length === new Set(wanted).size;
};

async function checkReady(user: any, input: ReadyDefinition): Promise<ReadyDefinition> {
  const info = targetMetric(input.metric)!;
  const clean: ReadyDefinition = { kind: "READY", metric: input.metric, credit: info.owned ? input.credit : "THEN" };
  if (info.choice === "statuses") {
    const keys = [...new Set((input.statuses ?? []).map((status) => leadStatusKey(status)))];
    if (!keys.length) throw new TargetError("Choose at least one status.", "definition");
    const list = await nameLists(user)("leadStatus");
    if (keys.some((key) => !list.options.some((option) => option.id === key))) throw new TargetError("One of the statuses isn't in this workspace any more. Choose again.", "definition");
    clean.statuses = keys;
  }
  if (info.choice === "stages") {
    const stages = [...new Set(input.stageIds ?? [])];
    if (!stages.length) throw new TargetError("Choose at least one stage.", "definition");
    if (!(await known(user.tenantId, "StageDefinition", stages))) throw new TargetError("One of the stages isn't in this workspace any more. Choose again.", "definition");
    clean.stageIds = stages;
  }
  if (info.choice === "opportunityType" && input.opportunityTypeId) {
    if (!(await known(user.tenantId, "OpportunityType", [input.opportunityTypeId]))) throw new TargetError("That opportunity type isn't in this workspace any more. Choose again.", "definition");
    clean.opportunityTypeId = input.opportunityTypeId;
  }
  if (info.choice === "outcomes" && input.outcomeIds?.length) {
    const outcomes = [...new Set(input.outcomeIds)];
    if (!(await known(user.tenantId, "DispositionOutcome", outcomes))) throw new TargetError("One of the outcomes isn't in this workspace any more. Choose again.", "definition");
    clean.outcomeIds = outcomes;
  }
  if ((info.choice === "statuses" || info.choice === "stages") && input.mustStay) clean.mustStay = true;
  return clean;
}

const flat = (conditions: DesignConditions) => conditions.flatMap((item) => ("anyOf" in item ? item.anyOf : [item]));

async function checkCustom(user: any, input: CustomDefinition): Promise<CustomDefinition> {
  const catalog = await fieldCatalog(user.tenantId, input.records);
  const date = catalog.fields.get(input.date);
  if (!date || date.type !== "date") throw new TargetError("Choose the date that says which week or month a record belongs to.", "definition");
  // A joined date is worked out per viewer and moves; a target needs one that stays on the record.
  if (date.join) throw new TargetError(`"${date.label}" can't decide the week or month. Choose a date of the record itself.`, "definition");
  if (flat(input.conditions).some((item) => [item.value].flat().some((value) => value === "@me" || value === "@myteam"))) {
    throw new TargetError('A target counts for everyone at once, so a condition can\'t say "me" or "my team".', "definition");
  }
  if (input.of === "sum" && !input.field) throw new TargetError("Choose the number field to add up.", "definition");
  const design: ReportDesign = {
    version: 1, period: "ALL_TIME", sets: [{ key: "target", label: "Target", records: input.records, date: input.date, conditions: input.conditions }],
    figures: [{ set: "target", label: "Target", of: input.of, ...(input.of === "sum" ? { field: input.field } : {}) }],
  };
  let checked: ReportDesign;
  try {
    checked = await checkDesign(user, design);
  } catch (error) {
    if (!(error instanceof DesignProblemError)) throw error;
    const problem = error.problems[0].replace(/^(?:sets|figures)\[0\](?:\.conditions\[\d+\](?:\.anyOf\[\d+\])?)?: /, "");
    throw new TargetError(`${problem.charAt(0).toUpperCase()}${problem.slice(1)}.`, "definition");
  }
  const type = input.of === "sum" ? measureType({ label: "", of: "sum", field: input.field }, catalog.fields.get(input.field!) ?? null) : "count";
  const definition: CustomDefinition = {
    kind: "CUSTOM", records: input.records, date: input.date, conditions: checked.sets[0].conditions ?? [], of: input.of, ...(input.of === "sum" ? { field: input.field } : {}),
    unit: type === "count" ? "count" : type === "money" ? "money" : type === "minutes" ? "minutes" : "number", credit: "THEN",
  };
  return { ...definition, credit: hasOwnerHistory(definition) ? input.credit : "THEN" };
}

/** The definition with names turned into ids and nothing it doesn't use, or a TargetError in plain words. */
export async function checkTargetDefinition(user: any, input: unknown): Promise<TargetDefinition> {
  const parsed = targetDefinitionSchema.safeParse(input);
  if (!parsed.success) throw new TargetError("What the target counts isn't complete. Check each choice.", "definition");
  return parsed.data.kind === "READY" ? checkReady(user, parsed.data as ReadyDefinition) : checkCustom(user, parsed.data as CustomDefinition);
}

const either = (words: string[]) => (words.length > 3 ? `${words.slice(0, 3).join(", ")} or ${words.length - 3} more` : words.length > 1 ? `${words.slice(0, -1).join(", ")} or ${words.at(-1)}` : words[0] ?? "");

/** One line for lists: "Leads moved to Interested or Follow up". */
export function targetDescriber(user: any) {
  const names = nameLists(user);
  let outcomes: Promise<Map<string, string>> | null = null;
  const outcomeNames = () => (outcomes ??= query<{ id: string; name: string }>(`select id::text as id, name from "DispositionOutcome" where "tenantId" = $1`, [user.tenantId]).then((rows) => new Map(rows.map((row) => [row.id, row.name]))));
  return async (definition: TargetDefinition): Promise<string> => {
    if (definition.kind === "READY") {
      const info = targetMetric(definition.metric);
      if (!info) return "Something this version can't count";
      if (definition.statuses) { const list = await names("leadStatus"); return `Leads moved to ${either(definition.statuses.map((key) => list.label(key)))}`; }
      if (definition.stageIds) { const list = await names("stage"); return `Opportunities moved to ${either(definition.stageIds.map((id) => list.label(id)))}`; }
      if (definition.opportunityTypeId) return `${info.label}: ${(await names("opportunityType")).label(definition.opportunityTypeId)}`;
      if (definition.outcomeIds) { const list = await outcomeNames(); return `Dispositions saved: ${either(definition.outcomeIds.map((id) => list.get(id) ?? "an outcome that was deleted"))}`; }
      return info.label;
    }
    const { fields } = await fieldCatalog(user.tenantId, definition.records);
    const date = fields.get(definition.date)?.label ?? "a deleted date";
    const what = definition.of === "count" ? DESIGN_RECORD_LABEL[definition.records] : `${fields.get(definition.field!)?.label ?? "A deleted field"} of ${DESIGN_RECORD_LABEL[definition.records].toLowerCase()}`;
    const count = definition.conditions.length;
    return `${what}, by ${date.charAt(0).toLowerCase()}${date.slice(1)}${count ? `, with ${count} ${count === 1 ? "condition" : "conditions"}` : ""}`;
  };
}

