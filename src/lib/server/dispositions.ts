import { assertTenantModule } from "@/lib/server/module-entitlements";
import { randomUUID } from "crypto";
import { query, queryOne, execute } from "@/lib/db/query";
import { createAuditLog } from "@/lib/server/crm";
import { getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import { createTaskForTenant } from "@/lib/repositories/tasks-postgres";
import { runAutomationsForEvent } from "@/lib/repositories/automations-postgres";
import { removeCallFromQueue } from "@/lib/server/call-queues";
import { currentAiOrigin } from "@/lib/server/ai-origin";
import { isContactField } from "@/lib/server/mcp/contact-fields";
import { assertCanLogCampaignMemberOutcome, recordCallCampaignAttemptOutcome } from "@/lib/server/call-campaigns";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { getCallLogForUser } from "@/lib/server/call-log-access";
import { logEvent } from "@/lib/server/logger";
import { mergeDispositionWithCall } from "@/lib/telephony-call-status";
import { DEFAULT_SERVER_TIME_ZONE, getTenantTimeZone, isWallClockText, parseInWorkspaceZone } from "@/lib/server/date-format";
import { BUILT_IN_KEYS, DISPOSITION_TARGET_FIELDS, dispositionFormFields, displayDispositionValue, effectiveFieldModes, effectiveLeadStatus, effectiveOpportunityStage, normalizeDispositionValue, type DispositionFieldMode } from "@/lib/call-disposition-fields";
import { hideContactsInText, hideContactsInValue, maskLinkedColumns } from "@/lib/server/record-privacy";
import { leadNameSql } from "@/lib/server/open-links";
import { applyRecordScopeClause, orReportsClause } from "@/lib/server/record-scope";
import { canReadRecordModule } from "@/lib/server/template-access";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { UserError } from "@/lib/user-error";

type TenantUser = {
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
};

// The fixed, known set of a disposition's own built-in capture fields that an admin can mark
// required per outcome -- deliberately not a full FieldDefinition/CustomFieldManager
// registration (the pattern OpportunityType/ActivityType use for genuinely open-ended custom
// fields), since this set is closed and specific to logging a call outcome.
const REQUIRABLE_FIELDS = new Set(["reasonLost", "interestLevel", "nextAction", "callbackAt", "notes"]);

const OUTCOME_COLUMNS = 'id, "groupId", "parentOutcomeId", name, "order", "isActive", "requiredFields", "fieldSettings", "leadStatusKey", "opportunityStages", "subOutcomeRequired", "createdAt", "updatedAt"';

function sanitizeRequiredFields(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item)).filter((item) => REQUIRABLE_FIELDS.has(item)))];
}

// ---- Disposition groups ----

export async function listDispositionGroupsForTenant(user: TenantUser) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const [groups, outcomes] = await Promise.all([
    query<any>(
      `select id, name, "order", "isActive", "createdAt", "updatedAt" from "DispositionGroup" where "tenantId" = $1 order by "order" asc, "createdAt" asc`,
      [tenantId],
    ),
    query<any>(
      `select ${OUTCOME_COLUMNS}
       from "DispositionOutcome" where "tenantId" = $1 order by "order" asc, "createdAt" asc`,
      [tenantId],
    ),
  ]);
  const outcomesByGroup = new Map<string, any[]>();
  for (const outcome of outcomes) {
    const list = outcomesByGroup.get(outcome.groupId) ?? [];
    list.push(outcome);
    outcomesByGroup.set(outcome.groupId, list);
  }
  return groups.map((group) => ({ ...group, outcomes: outcomesByGroup.get(group.id) ?? [] }));
}

export async function createDispositionGroupForTenant(user: TenantUser, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const name = String(input.name ?? "").trim();
  if (!name) throw new Error("NAME_REQUIRED");
  const now = new Date().toISOString();
  const last = await queryOne<{ order: number }>(
    `select "order" from "DispositionGroup" where "tenantId" = $1 order by "order" desc limit 1`,
    [tenantId],
  );
  const order = typeof input.order === "number" ? Number(input.order) : Number(last?.order ?? 0) + 1;
  const row = await queryOne<any>(
    `insert into "DispositionGroup" (id, "tenantId", name, "order", "isActive", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $6)
     returning id, name, "order", "isActive", "createdAt", "updatedAt"`,
    [randomUUID(), tenantId, name, order, input.isActive !== false, now],
  );
  await createAuditLog(user, "CREATE", "DISPOSITION_GROUP", row!.id, null, row, null).catch(() => undefined);
  return row;
}

export async function updateDispositionGroupForTenant(user: TenantUser, id: string, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const sets: string[] = [];
  const values: unknown[] = [];
  let index = 1;
  if ("name" in input) {
    const name = String(input.name ?? "").trim();
    if (!name) throw new Error("NAME_REQUIRED");
    sets.push(`name = $${index++}`);
    values.push(name);
  }
  if ("order" in input) {
    sets.push(`"order" = $${index++}`);
    values.push(Number(input.order ?? 0));
  }
  if ("isActive" in input) {
    sets.push(`"isActive" = $${index++}`);
    values.push(input.isActive !== false);
  }
  sets.push(`"updatedAt" = $${index++}`);
  values.push(new Date().toISOString());
  values.push(tenantId, id);
  const row = await queryOne<any>(
    `update "DispositionGroup" set ${sets.join(", ")} where "tenantId" = $${index++} and id = $${index}
     returning id, name, "order", "isActive", "createdAt", "updatedAt"`,
    values,
  );
  if (!row) throw new Error("DISPOSITION_GROUP_NOT_FOUND");
  await createAuditLog(user, "UPDATE", "DISPOSITION_GROUP", row.id, null, row, null).catch(() => undefined);
  return row;
}

export async function deleteDispositionGroupForTenant(user: TenantUser, id: string) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  await execute(`delete from "DispositionGroup" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  await createAuditLog(user, "DELETE", "DISPOSITION_GROUP", id, null, null, null).catch(() => undefined);
}

export async function reorderDispositionGroupsForTenant(user: TenantUser, ids: string[]) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const now = new Date().toISOString();
  await Promise.all(
    ids.map((id, index) =>
      execute(`update "DispositionGroup" set "order" = $1, "updatedAt" = $2 where "tenantId" = $3 and id = $4`, [
        index + 1,
        now,
        tenantId,
        id,
      ]),
    ),
  );
}

// ---- Outcome rules: field settings and status / stage mapping (16 Dec 2026) ----

async function dispositionFieldKeys(tenantId: string) {
  const rows = await query<{ key: string }>(`select key from "DispositionField" where "tenantId" = $1`, [tenantId]);
  return new Set([...BUILT_IN_KEYS, ...rows.map((row) => row.key)]);
}

const JSON_RULE_COLUMNS = new Set(["fieldSettings", "opportunityStages", "requiredFields"]);

// The rule columns an outcome update or create may set, validated. Only keys present in the input.
async function outcomeRuleColumns(tenantId: string, input: Record<string, unknown>) {
  const columns: Record<string, unknown> = {};
  if ("fieldSettings" in input) {
    const raw = input.fieldSettings;
    if (raw === null) {
      columns.fieldSettings = null;
    } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const keys = await dispositionFieldKeys(tenantId);
      const settings: Record<string, DispositionFieldMode> = {};
      for (const [key, mode] of Object.entries(raw as Record<string, unknown>)) {
        if (keys.has(key) && (mode === "HIDDEN" || mode === "SHOWN" || mode === "REQUIRED")) settings[key] = mode;
      }
      columns.fieldSettings = JSON.stringify(settings);
      // Older readers (reports, the previous image) still look at requiredFields.
      columns.requiredFields = JSON.stringify(Object.entries(settings).filter(([key, mode]) => mode === "REQUIRED" && REQUIRABLE_FIELDS.has(key)).map(([key]) => key));
    } else {
      throw new Error("DISPOSITION_RULES_INVALID");
    }
  }
  if ("leadStatusKey" in input) {
    const raw = input.leadStatusKey;
    if (raw === null || raw === "") {
      columns.leadStatusKey = raw;
    } else {
      const status = await queryOne<{ key: string }>(`select key from "LeadStatusDefinition" where "tenantId" = $1 and key = $2 limit 1`, [tenantId, String(raw)]);
      if (!status) throw new Error("DISPOSITION_LEAD_STATUS_UNKNOWN");
      columns.leadStatusKey = status.key;
    }
  }
  if ("opportunityStages" in input) {
    const raw = input.opportunityStages;
    if (raw === null) {
      columns.opportunityStages = null;
    } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const stages: Record<string, string> = {};
      for (const [typeId, stageId] of Object.entries(raw as Record<string, unknown>)) {
        if (stageId === "" || stageId === null) {
          stages[typeId] = "";
          continue;
        }
        const stage = await queryOne(`select id from "StageDefinition" where "tenantId" = $1 and id = $2 and "opportunityTypeId" = $3 limit 1`, [tenantId, String(stageId), typeId]);
        if (!stage) throw new Error("DISPOSITION_STAGE_UNKNOWN");
        stages[typeId] = String(stageId);
      }
      columns.opportunityStages = JSON.stringify(stages);
    } else {
      throw new Error("DISPOSITION_RULES_INVALID");
    }
  }
  if ("subOutcomeRequired" in input) columns.subOutcomeRequired = input.subOutcomeRequired !== false;
  return columns;
}

async function updateOutcomeRuleColumns(tenantId: string, id: string, rules: Record<string, unknown>) {
  const names = Object.keys(rules);
  const sets = names.map((name, index) => `"${name}" = $${index + 1}${JSON_RULE_COLUMNS.has(name) ? "::jsonb" : ""}`);
  return queryOne<any>(
    `update "DispositionOutcome" set ${sets.join(", ")}, "updatedAt" = now() where "tenantId" = $${names.length + 1} and id = $${names.length + 2} returning ${OUTCOME_COLUMNS}`,
    [...names.map((name) => rules[name]), tenantId, id],
  );
}

// ---- Disposition outcomes ----

export async function createDispositionOutcomeForTenant(user: TenantUser, groupId: string, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const name = String(input.name ?? "").trim();
  if (!name) throw new Error("NAME_REQUIRED");
  const group = await queryOne<any>(`select id from "DispositionGroup" where "tenantId" = $1 and id = $2`, [tenantId, groupId]);
  if (!group) throw new Error("DISPOSITION_GROUP_NOT_FOUND");
  // Rules are checked before anything is written, so a refused save never leaves an outcome behind.
  const rules = await outcomeRuleColumns(tenantId, input);
  const parentOutcomeId = input.parentOutcomeId ? String(input.parentOutcomeId) : null;
  if (parentOutcomeId) {
    const parent = await queryOne<any>(
      `select id from "DispositionOutcome" where "tenantId" = $1 and id = $2 and "groupId" = $3`,
      [tenantId, parentOutcomeId, groupId],
    );
    if (!parent) throw new Error("PARENT_OUTCOME_NOT_FOUND");
  }
  const now = new Date().toISOString();
  const last = await queryOne<{ order: number }>(
    `select "order" from "DispositionOutcome" where "tenantId" = $1 and "groupId" = $2 order by "order" desc limit 1`,
    [tenantId, groupId],
  );
  const order = typeof input.order === "number" ? Number(input.order) : Number(last?.order ?? 0) + 1;
  const row = await queryOne<any>(
    `insert into "DispositionOutcome" (id, "tenantId", "groupId", "parentOutcomeId", name, "order", "isActive", "requiredFields", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
     returning ${OUTCOME_COLUMNS}`,
    [
      randomUUID(),
      tenantId,
      groupId,
      parentOutcomeId,
      name,
      order,
      input.isActive !== false,
      JSON.stringify(sanitizeRequiredFields(input.requiredFields)),
      now,
    ],
  );
  const created = Object.keys(rules).length ? await updateOutcomeRuleColumns(tenantId, row!.id, rules) : row;
  await createAuditLog(user, "CREATE", "DISPOSITION_OUTCOME", created!.id, null, created, null).catch(() => undefined);
  return created;
}

export async function updateDispositionOutcomeForTenant(user: TenantUser, id: string, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const sets: string[] = [];
  const values: unknown[] = [];
  let index = 1;
  if ("name" in input) {
    const name = String(input.name ?? "").trim();
    if (!name) throw new Error("NAME_REQUIRED");
    sets.push(`name = $${index++}`);
    values.push(name);
  }
  if ("order" in input) {
    sets.push(`"order" = $${index++}`);
    values.push(Number(input.order ?? 0));
  }
  if ("isActive" in input) {
    sets.push(`"isActive" = $${index++}`);
    values.push(input.isActive !== false);
  }
  if ("requiredFields" in input && !(input.fieldSettings && typeof input.fieldSettings === "object")) {
    sets.push(`"requiredFields" = $${index++}`);
    values.push(JSON.stringify(sanitizeRequiredFields(input.requiredFields)));
  }
  for (const [name, value] of Object.entries(await outcomeRuleColumns(tenantId, input))) {
    sets.push(`"${name}" = $${index++}${JSON_RULE_COLUMNS.has(name) ? "::jsonb" : ""}`);
    values.push(value);
  }
  sets.push(`"updatedAt" = $${index++}`);
  values.push(new Date().toISOString());
  values.push(tenantId, id);
  const row = await queryOne<any>(
    `update "DispositionOutcome" set ${sets.join(", ")} where "tenantId" = $${index++} and id = $${index}
     returning ${OUTCOME_COLUMNS}`,
    values,
  );
  if (!row) throw new Error("DISPOSITION_OUTCOME_NOT_FOUND");
  await createAuditLog(user, "UPDATE", "DISPOSITION_OUTCOME", row.id, null, row, null).catch(() => undefined);
  return row;
}

export async function deleteDispositionOutcomeForTenant(user: TenantUser, id: string) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  await execute(`delete from "DispositionOutcome" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  await createAuditLog(user, "DELETE", "DISPOSITION_OUTCOME", id, null, null, null).catch(() => undefined);
}

export async function reorderDispositionOutcomesForTenant(user: TenantUser, groupId: string, ids: string[]) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const now = new Date().toISOString();
  await Promise.all(
    ids.map((id, index) =>
      execute(
        `update "DispositionOutcome" set "order" = $1, "updatedAt" = $2 where "tenantId" = $3 and "groupId" = $4 and id = $5`,
        [index + 1, now, tenantId, groupId, id],
      ),
    ),
  );
}

// ---- Added fields (16 Dec 2026) ----

const FIELD_COLUMNS = 'id, key, label, type, options, "targetEntity", "targetField", "order", "isActive", "createdAt", "updatedAt"';
const FIELD_TYPES = new Set(["TEXT", "LONG_TEXT", "NUMBER", "DATE", "DATETIME", "DROPDOWN", "MULTI_SELECT", "BOOLEAN"]);

export async function listDispositionFieldsForTenant(user: TenantUser) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  return query<any>(`select ${FIELD_COLUMNS} from "DispositionField" where "tenantId" = $1 order by "order" asc, "createdAt" asc`, [tenantId]);
}

function fieldKeyFrom(label: string) {
  const base = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "field";
  return /^[a-z]/.test(base) ? base : `f_${base}`;
}

function cleanOptions(type: string, raw: unknown): string[] {
  if (type !== "DROPDOWN" && type !== "MULTI_SELECT") return [];
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/\r?\n|,/) : [];
  const options = [...new Set(list.map((item) => String(item).trim()).filter(Boolean))].slice(0, 100);
  if (!options.length) throw new Error("DISPOSITION_FIELD_OPTIONS_REQUIRED");
  return options;
}

// A field written into a lead or opportunity field: a known base field or one of that record's custom fields.
async function cleanTarget(tenantId: string, entity: unknown, field: unknown): Promise<{ targetEntity: string | null; targetField: string | null }> {
  if (!entity || !field) return { targetEntity: null, targetField: null };
  const targetEntity = String(entity).toUpperCase();
  if (targetEntity !== "LEAD" && targetEntity !== "OPPORTUNITY") throw new Error("DISPOSITION_FIELD_TARGET_INVALID");
  const targetField = String(field);
  if (DISPOSITION_TARGET_FIELDS[targetEntity].some((item) => item.key === targetField)) return { targetEntity, targetField };
  const custom = targetField.startsWith("customFields.") ? targetField.slice("customFields.".length) : null;
  if (custom) {
    const exists = await queryOne(
      `select f.id from "FieldDefinition" f join "ObjectDefinition" o on o.id = f."objectId"
       where f."tenantId" = $1 and f."isCustom" = true and f."deletedAt" is null and f.key = $2 and lower(o.name) = $3 limit 1`,
      [tenantId, custom, targetEntity.toLowerCase()],
    );
    if (exists) return { targetEntity, targetField };
  }
  throw new Error("DISPOSITION_FIELD_TARGET_INVALID");
}

export async function createDispositionFieldForTenant(user: TenantUser, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const label = String(input.label ?? "").trim();
  if (!label) throw new Error("NAME_REQUIRED");
  const type = String(input.type ?? "");
  if (!FIELD_TYPES.has(type)) throw new Error("DISPOSITION_FIELD_TYPE_INVALID");
  const options = cleanOptions(type, input.options);
  const target = await cleanTarget(tenantId, input.targetEntity, input.targetField);
  let key = fieldKeyFrom(label);
  const taken = new Set([...BUILT_IN_KEYS, ...(await query<{ key: string }>(`select key from "DispositionField" where "tenantId" = $1`, [tenantId])).map((row) => row.key)]);
  for (let n = 2; taken.has(key); n++) key = `${fieldKeyFrom(label)}_${n}`;
  const last = await queryOne<{ order: number }>(`select "order" from "DispositionField" where "tenantId" = $1 order by "order" desc limit 1`, [tenantId]);
  const row = await queryOne<any>(
    `insert into "DispositionField" (id, "tenantId", key, label, type, options, "targetEntity", "targetField", "order", "isActive", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, now(), now()) returning ${FIELD_COLUMNS}`,
    [randomUUID(), tenantId, key, label, type, JSON.stringify(options), target.targetEntity, target.targetField, Number(last?.order ?? 0) + 1, input.isActive !== false],
  );
  await createAuditLog(user, "CREATE", "DISPOSITION_FIELD", row!.id, null, row, null).catch(() => undefined);
  return row;
}

export async function updateDispositionFieldForTenant(user: TenantUser, id: string, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const existing = await queryOne<any>(`select ${FIELD_COLUMNS} from "DispositionField" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  if (!existing) throw new Error("DISPOSITION_FIELD_NOT_FOUND");
  const label = "label" in input ? String(input.label ?? "").trim() : existing.label;
  if (!label) throw new Error("NAME_REQUIRED");
  // The type is fixed once created (saved answers keep their meaning); options and the target can change.
  const options = "options" in input ? cleanOptions(existing.type, input.options) : existing.options;
  const target = "targetEntity" in input || "targetField" in input ? await cleanTarget(tenantId, input.targetEntity, input.targetField) : { targetEntity: existing.targetEntity, targetField: existing.targetField };
  const isActive = "isActive" in input ? input.isActive !== false : existing.isActive;
  const row = await queryOne<any>(
    `update "DispositionField" set label = $1, options = $2::jsonb, "targetEntity" = $3, "targetField" = $4, "isActive" = $5, "updatedAt" = now()
     where "tenantId" = $6 and id = $7 returning ${FIELD_COLUMNS}`,
    [label, JSON.stringify(options), target.targetEntity, target.targetField, isActive, tenantId, id],
  );
  await createAuditLog(user, "UPDATE", "DISPOSITION_FIELD", id, existing, row, null).catch(() => undefined);
  return row;
}

export async function deleteDispositionFieldForTenant(user: TenantUser, id: string) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  // Answers already saved keep their value in the disposition's history text.
  await execute(`delete from "DispositionField" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  await createAuditLog(user, "DELETE", "DISPOSITION_FIELD", id, null, null, null).catch(() => undefined);
}

export async function reorderDispositionFieldsForTenant(user: TenantUser, ids: string[]) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  for (const [index, id] of ids.entries()) {
    await execute(`update "DispositionField" set "order" = $1, "updatedAt" = now() where "tenantId" = $2 and id = $3`, [index + 1, tenantId, id]);
  }
}

// ---- Workspace switch: outcomes update lead status, opportunity stage and mapped fields ----

export async function getDispositionSettingsForTenant(user: TenantUser) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const row = await queryOne<{ mappingEnabled: boolean }>(`select "mappingEnabled" from "DispositionSettings" where "tenantId" = $1`, [tenantId]);
  return { mappingEnabled: !!row?.mappingEnabled };
}

export async function updateDispositionSettingsForTenant(user: TenantUser, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const mappingEnabled = input.mappingEnabled === true;
  await execute(
    `insert into "DispositionSettings" ("tenantId", "mappingEnabled", "updatedAt") values ($1, $2, now())
     on conflict ("tenantId") do update set "mappingEnabled" = excluded."mappingEnabled", "updatedAt" = now()`,
    [tenantId, mappingEnabled],
  );
  await createAuditLog(user, "UPDATE", "DISPOSITION_SETTINGS", tenantId, null, { mappingEnabled }, null).catch(() => undefined);
  return { mappingEnabled };
}

// ---- Logging a call disposition ----

export type LogCallDispositionInput = {
  callLogId?: string | null;
  leadId?: string | null;
  opportunityId?: string | null;
  activityId?: string | null;
  dispositionOutcomeId: string;
  reasonLost?: string | null;
  interestLevel?: "HOT" | "WARM" | "COLD" | null;
  nextAction?: string | null;
  callbackAt?: string | null;
  notes?: string | null;
  campaignMemberId?: string | null;
  // Values of the fields an admin added, by field key.
  fieldValues?: Record<string, unknown> | null;
};

// Who may read a logged outcome: the person who logged it, their managers, and anyone who can open its lead
// or opportunity (26 Dec 2026; before that, anyone in the workspace could read the latest 100). Someone who
// can open every record sees every outcome, also one logged on a call without a record, and so does an admin
// (the call centre's team list; the same rule as call logs). A record the person can't open isn't named, also
// not to the one who logged the outcome (27 Dec 2026, as in every other list).
function callOutcomeScope(user: TenantUser, values: unknown[]): { where: string | null; leadName: string; opportunityTitle: string } {
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  const { isTenantAdmin, isPlatformAdmin } = user as { isTenantAdmin?: boolean; isPlatformAdmin?: boolean };
  if (isTenantAdmin || isPlatformAdmin || isTenantAdminPermissions(permissions)) return { where: null, leadName: "l.name", opportunityTitle: "op.title" };
  const readsLeads = canReadRecordModule(user as any, "LEAD");
  const readsOpportunities = canReadRecordModule(user as any, "OPPORTUNITY");
  const lead: string[] = [];
  const opportunity: string[] = [];
  if (readsLeads) applyRecordScopeClause(lead, values, user, "LEAD", 1, "l");
  if (readsOpportunities) applyRecordScopeClause(opportunity, values, user, "OPPORTUNITY", 1, "op");
  if (readsLeads && readsOpportunities && !lead.length && !opportunity.length) return { where: null, leadName: "l.name", opportunityTitle: "op.title" };

  values.push((user as { recordScopeActorId?: string | null }).recordScopeActorId ?? user.id);
  const me = values.length;
  const author = `(cd."createdBy" = $${me}${orReportsClause(user, 'cd."createdBy"', me, 1)})`;
  const leadOpen = readsLeads ? `(${["l.id is not null", ...lead].join(" and ")})` : "false";
  const opportunityOpen = readsOpportunities ? `(${["op.id is not null", ...opportunity].join(" and ")})` : "false";
  return {
    where: `(${author} or ${leadOpen} or ${opportunityOpen})`,
    // Also the lead of an opportunity of theirs, whose name is the opportunity's own.
    leadName: leadNameSql(user as any, values, "l"),
    opportunityTitle: `case when ${opportunityOpen} then op.title end`,
  };
}

export async function listCallDispositionsForTenant(
  user: TenantUser,
  filter: { leadId?: string | null; opportunityId?: string | null; callLogId?: string | null; createdBy?: string | null } = {},
) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const conditions = [`cd."tenantId" = $1`];
  const values: unknown[] = [tenantId];
  if (filter.leadId) {
    conditions.push(`cd."leadId" = $${values.length + 1}`);
    values.push(filter.leadId);
  }
  if (filter.opportunityId) {
    conditions.push(`cd."opportunityId" = $${values.length + 1}`);
    values.push(filter.opportunityId);
  }
  if (filter.callLogId) {
    conditions.push(`cd."callLogId" = $${values.length + 1}`);
    values.push(filter.callLogId);
  }
  if (filter.createdBy) {
    conditions.push(`cd."createdBy" = $${values.length + 1}`);
    values.push(filter.createdBy);
  }
  const scope = callOutcomeScope(user, values);
  if (scope.where) conditions.push(scope.where);
  const rows = await query<any>(
    `select cd.*, o.name as "outcomeName", parent.name as "parentOutcomeName", g.name as "groupName",
            ${scope.leadName} as "leadName", ${scope.opportunityTitle} as "opportunityTitle", op."opportunityTypeId"
     from "CallDisposition" cd
     left join "DispositionOutcome" o on o.id = cd."dispositionOutcomeId"
     left join "DispositionOutcome" parent on parent.id = o."parentOutcomeId"
     left join "DispositionGroup" g on g.id = o."groupId"
     left join "Lead" l on l.id = cd."leadId" and l."tenantId" = cd."tenantId"
     left join "Opportunity" op on op.id = cd."opportunityId" and op."tenantId" = cd."tenantId"
     where ${conditions.join(" and ")}
     order by cd."createdAt" desc
     limit 100`,
    values,
  );
  // The lead's name, the opportunity's title and typed numbers follow the field rules (23 Dec 2026).
  return maskLinkedColumns(user as any, rows, { lead: { leadName: "name" }, opportunity: { opportunityTitle: "title" }, opportunityType: "opportunityTypeId" })
    .map((row) => ({ ...row, notes: hideContactsInText(user as any, row.notes), nextAction: hideContactsInText(user as any, row.nextAction), fieldValues: hideContactsInValue(user as any, row.fieldValues) }));
}

// Logging an outcome (the "Disposition" button). Owner decisions, 16 Dec 2026:
//   - fields shown and mandatory per outcome / sub-outcome (call-disposition-fields.ts); a sub-outcome
//     must be picked when the outcome requires one;
//   - every outcome becomes a "Call Disposition" activity on the lead's (and opportunity's) timeline;
//   - when the workspace switch is on: the lead's status, the opportunity's stage and fields mapped to
//     lead / opportunity fields are updated. Those updates go through the normal record writers under
//     this user's field permissions (a read-only or hidden field is left alone); a failed update never
//     undoes the saved outcome and is reported back.
// A callback time still creates a Task (Task.dueAt), as before.
export async function logCallDispositionForTenant(user: TenantUser, rawInput: LogCallDispositionInput) {
  let input = rawInput;
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  if (!input.dispositionOutcomeId) throw new Error("DISPOSITION_OUTCOME_REQUIRED");
  // A campaign call's outcome: only its agent, that agent's managers and admins (owner decision 8,
  // 25 Dec 2026). Asked before anything is written, so a refused request leaves no outcome, task or activity.
  const member = input.campaignMemberId ? await assertCanLogCampaignMemberOutcome(user, String(input.campaignMemberId)) : null;
  // The outcome is about the record that is in the campaign, also when the request names no record.
  if (member && !input.leadId && !input.opportunityId) input = { ...input, leadId: member.leadId, opportunityId: member.opportunityId };

  const chosen = await queryOne<any>(`select ${OUTCOME_COLUMNS} from "DispositionOutcome" where "tenantId" = $1 and id = $2`, [tenantId, input.dispositionOutcomeId]);
  if (!chosen) throw new Error("DISPOSITION_OUTCOME_NOT_FOUND");
  const parent = chosen.parentOutcomeId ? await queryOne<any>(`select ${OUTCOME_COLUMNS} from "DispositionOutcome" where "tenantId" = $1 and id = $2`, [tenantId, chosen.parentOutcomeId]) : null;
  const outcome = parent ?? chosen;
  const subOutcome = parent ? chosen : null;
  if (!subOutcome && outcome.subOutcomeRequired !== false) {
    const children = await queryOne(`select 1 as found from "DispositionOutcome" where "tenantId" = $1 and "parentOutcomeId" = $2 and "isActive" limit 1`, [tenantId, outcome.id]);
    if (children) throw new Error("DISPOSITION_SUB_OUTCOME_REQUIRED");
  }

  // Fields: the five built-in ones and the ones added for this workspace.
  const added = (await query<any>(`select ${FIELD_COLUMNS} from "DispositionField" where "tenantId" = $1 and "isActive"`, [tenantId])).map((row) => ({ ...row, options: Array.isArray(row.options) ? row.options : [], builtIn: false }));
  const formFields = dispositionFormFields(added);
  const modes = effectiveFieldModes(outcome, subOutcome, formFields.map((field) => field.key));
  const builtInInput = input as unknown as Record<string, unknown>;
  const rawValues = input.fieldValues && typeof input.fieldValues === "object" ? input.fieldValues : {};
  const givenFor = (field: { key: string; builtIn: boolean }) => (field.builtIn ? builtInInput[field.key] : (rawValues as Record<string, unknown>)[field.key]);
  // Read only when the outcome has a date and time in it.
  const timeZone = formFields.some((field) => field.type === "DATETIME" && givenFor(field)) ? await getTenantTimeZone(tenantId) : DEFAULT_SERVER_TIME_ZONE;
  const values: Record<string, unknown> = {};
  for (const field of formFields) {
    const mode = modes[field.key] ?? "HIDDEN";
    if (mode === "HIDDEN") continue;
    const given = givenFor(field);
    // The screen sends an exact moment; a time without a zone (the API) is the workspace's own time.
    const raw = field.type === "DATETIME" && isWallClockText(given) ? parseInWorkspaceZone(given, timeZone)?.toISOString() ?? given : given;
    const normalized = normalizeDispositionValue(field, raw);
    if ("error" in normalized) throw new DispositionInputError(normalized.error);
    if (normalized.value === null && mode === "REQUIRED") throw new DispositionInputError(`${field.label} is required for this outcome.`);
    if (normalized.value !== null) values[field.key] = normalized.value;
  }
  // Built-in values only when shown for this outcome; hidden ones are dropped.
  input = {
    ...input,
    interestLevel: (values.interestLevel as any) ?? null,
    nextAction: (values.nextAction as string) ?? null,
    callbackAt: (values.callbackAt as string) ?? null,
    reasonLost: (values.reasonLost as string) ?? null,
    notes: (values.notes as string) ?? null,
  };
  const fieldValues: Record<string, unknown> = Object.fromEntries(Object.entries(values).filter(([key]) => !BUILT_IN_KEYS.has(key)));

  // An outcome for a call belongs to that call's records, and the call must be one this user
  // may see in this workspace.
  const call = input.callLogId ? await getCallLogForUser(user as any, input.callLogId) : null;
  if (call) input = mergeDispositionWithCall(input, call);

  // Record-access-scoped lookups (not raw tenant-only queries) so a disposition can't be
  // logged against a Lead/Opportunity the calling user isn't allowed to see.
  // One they can't open is accepted only when they were allowed to call it (27 Dec 2026): the call's own record,
  // a campaign member's, or the lead of an opportunity they can open. Nothing about it is told.
  let lead: any = null;
  let opportunity: any = null;
  if (input.opportunityId) {
    opportunity = await getOpportunityForTenant(user, input.opportunityId);
    if (!opportunity && [call?.opportunityId, member?.opportunityId].includes(input.opportunityId)) {
      opportunity = await queryOne<any>(`select id, "leadId", "opportunityTypeId", "stageId" from "Opportunity" where id = $1 and "tenantId" = $2`, [input.opportunityId, tenantId]);
    }
    if (!opportunity) throw new Error("OPPORTUNITY_NOT_FOUND");
  }
  if (input.leadId) {
    lead = await getLeadForTenant(user, input.leadId);
    if (!lead && ![call?.leadId, member?.leadId, opportunity?.leadId].includes(input.leadId)) throw new Error("LEAD_NOT_FOUND");
  }
  // The lead the outcome belongs to: the lead itself, or the opportunity's lead.
  const leadId: string | null = input.leadId || opportunity?.leadId || null;
  // A campaign call can't be closed with an outcome about another record: it would be saved on that
  // record, while the campaign counted its own lead as called. An opportunity in the campaign may come
  // with its own lead, and a lead with one of its own opportunities.
  if (member) {
    const sameRecord = member.opportunityId
      ? input.opportunityId === member.opportunityId && (!input.leadId || input.leadId === opportunity?.leadId)
      : leadId === member.leadId && (!opportunity || opportunity.leadId === member.leadId);
    if (!sameRecord) throw new Error("CALL_CAMPAIGN_MEMBER_OTHER_RECORD");
  }
  // An activity id that came with the request (the screens send none; the API accepts one) must be an
  // activity of this workspace on the same lead or opportunity, which were checked just above. It used
  // to be stored as sent, on the outcome and on its callback task. The call's own activity needs no check.
  if (input.activityId && input.activityId !== call?.activityId) {
    const linked = await queryOne<{ id: string }>(
      `select id from "Activity" where "tenantId" = $1 and id = $2 and "deletedAt" is null and ("leadId" = $3 or "opportunityId" = $4) limit 1`,
      [tenantId, String(input.activityId), leadId, input.opportunityId || null],
    );
    if (!linked) throw new Error("DISPOSITION_ACTIVITY_NOT_FOUND");
  }
  const outcomeLabel = subOutcome ? `${outcome.name} > ${subOutcome.name}` : outcome.name;

  let taskId: string | null = null;
  if (input.callbackAt) {
    const task = await createTaskForTenant(user, {
      title: `Callback: ${input.nextAction || outcomeLabel}`,
      description: input.notes || null,
      priority: "MEDIUM",
      leadId,
      opportunityId: input.opportunityId || null,
      activityId: input.activityId || null,
      dueAt: input.callbackAt,
      reminderAt: input.callbackAt,
    }).catch(() => null);
    taskId = task?.id ?? null;
  }

  // The "Call Disposition" activity: what the timelines and the Activities page show.
  const historyLines = [
    `Outcome: ${outcomeLabel}`,
    ...formFields
      .filter((field) => values[field.key] !== undefined)
      .map((field) => `${field.label}: ${displayDispositionValue(field, values[field.key], (iso) => `${new Date(iso).toLocaleString("en-IN", { timeZone, dateStyle: "medium", timeStyle: "short" }).replace(/\b[ap]m\b/, (half) => half.toUpperCase())}${timeZone === "Asia/Kolkata" ? " IST" : ""}`)}`),
  ];
  const now = new Date().toISOString();
  const row = await queryOne<any>(
    `insert into "CallDisposition" (
       id, "tenantId", "callLogId", "leadId", "opportunityId", "activityId", "dispositionOutcomeId",
       "reasonLost", "interestLevel", "nextAction", "callbackAt", notes, "taskId", "createdBy", "createdAt",
       "fieldValues", "dispositionActivityId"
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17)
     returning *`,
    [
      randomUUID(),
      tenantId,
      input.callLogId || null,
      leadId,
      input.opportunityId || null,
      input.activityId || null,
      input.dispositionOutcomeId,
      input.reasonLost || null,
      input.interestLevel || null,
      input.nextAction || null,
      input.callbackAt || null,
      input.notes || null,
      taskId,
      user.id,
      now,
      JSON.stringify(fieldValues),
      null,
    ],
  );

  // After the outcome is saved, so a failed save never leaves an orphan activity.
  if (leadId || input.opportunityId) {
    const { createActivityForTenant, ensureSystemActivityType } = await import("@/lib/repositories/activities-postgres");
    const activity = await createActivityForTenant(user as any, {
      typeId: await ensureSystemActivityType(user as any, "CALL_DISPOSITION"),
      leadId,
      opportunityId: input.opportunityId || null,
      notes: historyLines.join("\n"),
      completedAt: now,
    }, { system: true, linksChecked: true }).catch((error) => {
      logEvent("error", "CALL_DISPOSITION_ACTIVITY_FAILED", { tenantId, dispositionId: row!.id, error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) });
      return null;
    });
    if (activity?.id) {
      await execute(`update "CallDisposition" set "dispositionActivityId" = $1 where id = $2 and "tenantId" = $3`, [activity.id, row!.id, tenantId]);
      row!.dispositionActivityId = activity.id;
    }
  }

  await createAuditLog(user, "CREATE", "CALL_DISPOSITION", row!.id, null, row, null).catch(() => undefined);

  // The workspace's dialler may want the outcome too; it is sent from the outbox, never here.
  if (input.callLogId) {
    const { enqueueDispositionPush } = await import("@/lib/server/telephony-disposition-push");
    await enqueueDispositionPush(tenantId, { dispositionId: row!.id, callLogId: input.callLogId }).catch((error) => {
      logEvent("error", "TELEPHONY_DISPOSITION_PUSH_SKIPPED", { tenantId, callLogId: input.callLogId, dispositionId: row!.id, error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) });
    });
  }

  // A disposed call is resolved -- drop it out of the call-queue backlog.
  if (input.callLogId) {
    await removeCallFromQueue(tenantId, input.callLogId).catch(() => undefined);
  }

  // An unmatched call logged against a lead becomes that lead's call.
  if (call && !call.leadId && leadId) {
    await execute(`update "TelephonyCallLog" set "leadId" = $1 where id::text = $2 and "tenantId" = $3 and "leadId" is null`, [leadId, call.id, tenantId]).catch(() => undefined);
  }

  // A campaign call's attempt is finalized by its outcome.
  if (input.campaignMemberId) {
    await recordCallCampaignAttemptOutcome(user, input.campaignMemberId, { callbackAt: input.callbackAt ?? null, disposed: true }).catch(() => undefined);
  }

  const mapping = await applyDispositionMapping(user, tenantId, { outcome, subOutcome, leadId, opportunity, added, values, dispositionId: row!.id });

  if (leadId) {
    // An automation decides by the lead itself, also when the agent can't open it.
    const about = lead ?? (await getLeadForTenant(dispositionSystemActor(user, tenantId, row!.id) as any, leadId).catch(() => null)) ?? { id: leadId };
    await runAutomationsForEvent(user, "DISPOSITION_SELECTED", "LEAD", leadId, { ...about, dispositionOutcomeName: chosen.name }).catch(() => undefined);
  } else if (input.opportunityId) {
    await runAutomationsForEvent(user, "DISPOSITION_SELECTED", "OPPORTUNITY", input.opportunityId, { ...opportunity, dispositionOutcomeName: chosen.name }).catch(() => undefined);
  }

  return { ...row, mapping };
}

export class DispositionInputError extends Error {
  constructor(public readonly userMessage: string) {
    super("DISPOSITION_INPUT_INVALID");
    this.name = "DispositionInputError";
  }
}

/** In `notes`, when an AI app's outcome would have changed a phone number or address. */
export const CONTACT_LEFT = "CONTACT_LEFT";
/** Of the mapped fields, the ones that hold a phone number or an email address. */
async function contactFieldKeys(tenantId: string, fields: Array<{ targetField?: unknown }>): Promise<Set<string>> {
  const keys = fields.map((field) => String(field.targetField ?? "")).filter((key) => key.startsWith("customFields.")).map((key) => key.slice("customFields.".length));
  const rows = keys.length ? await query<{ key: string; label: string; type: string }>(`select key, label, type from "FieldDefinition" where "tenantId" = $1 and key = any($2::text[])`, [tenantId, keys]) : [];
  return new Set(["phone", "email", ...rows.filter(isContactField).map((row) => `customFields.${row.key}`)]);
}

type MappingResult = { lead: "updated" | "skipped" | "off" | "none"; opportunity: "updated" | "skipped" | "off" | "none"; notes: string[] };

// Lead status, opportunity stage and mapped fields, when the workspace switch is on. A system action
// (owner decision, 21 Dec 2026): done by the CRM, not the agent -- the agent's template and field rules
// don't limit it (they only decide what the agent may change by hand), and the record's history shows
// "System · Call disposition", like automations. Only records the agent could open or was allowed to call get here.
// The id is the agent's only as the audit log's stand-in (it must be a real user of the workspace,
// as for automations); the SYSTEM source is what history shows, and updatedBy stays empty. No role
// or templates: field rules and template actions don't apply to the CRM's own action.
function dispositionSystemActor(user: TenantUser, tenantId: string, dispositionId: string | null) {
  return { id: user.id, tenantId, changeSource: { kind: "SYSTEM" as const, id: dispositionId, label: "Call disposition" } };
}

async function applyDispositionMapping(
  user: TenantUser,
  tenantId: string,
  context: { outcome: any; subOutcome: any; leadId: string | null; opportunity: any; added: any[]; values: Record<string, unknown>; dispositionId?: string | null },
): Promise<MappingResult> {
  const system = dispositionSystemActor(user, tenantId, context.dispositionId ?? null);
  const result: MappingResult = { lead: "none", opportunity: "none", notes: [] };
  const settings = await queryOne<{ mappingEnabled: boolean }>(`select "mappingEnabled" from "DispositionSettings" where "tenantId" = $1`, [tenantId]);
  if (!settings?.mappingEnabled) return { lead: "off", opportunity: "off", notes: [] };

  // A phone number or address an AI app logged with a call isn't written over the record's own: that needs a person (SVC-10).
  const fromAi = !!currentAiOrigin(user as never), contacts = fromAi ? await contactFieldKeys(tenantId, context.added) : new Set<string>();
  const leadPatch: Record<string, unknown> = {};
  const opportunityPatch: Record<string, unknown> = {};
  const status = effectiveLeadStatus(context.outcome, context.subOutcome);
  if (status && context.leadId) leadPatch.status = status;
  const stage = context.opportunity ? effectiveOpportunityStage(context.outcome, context.subOutcome, context.opportunity.opportunityTypeId) : null;
  if (stage && stage !== context.opportunity?.stageId) opportunityPatch.stageId = stage;
  for (const field of context.added) {
    const value = context.values[field.key];
    if (value === undefined || !field.targetEntity || !field.targetField) continue;
    if (contacts.has(String(field.targetField))) { result.notes.push(CONTACT_LEFT); continue; }
    const patch = field.targetEntity === "LEAD" ? (context.leadId ? leadPatch : null) : (context.opportunity ? opportunityPatch : null);
    if (!patch) continue;
    const stored = Array.isArray(value) ? value.join(", ") : value;
    if (String(field.targetField).startsWith("customFields.")) {
      const customFields = (patch.customFields as Record<string, unknown>) ?? {};
      customFields[String(field.targetField).slice("customFields.".length)] = value;
      patch.customFields = customFields;
    } else {
      patch[field.targetField] = stored;
    }
  }

  if (Object.keys(leadPatch).length && context.leadId) {
    try {
      const { updateLeadForTenant } = await import("@/lib/repositories/leads-postgres");
      const save = () => updateLeadForTenant(system as any, context.leadId!, leadPatch);
      // A wrong email or a text that is too long never keeps the call's status and other answers from being saved.
      const updated = await save().catch((error) => {
        if (!(error instanceof UserError) || !error.fieldErrors) throw error;
        for (const field of Object.keys(error.fieldErrors)) delete leadPatch[field];
        result.notes.push(`Not saved on the lead: ${error.message}`);
        return Object.keys(leadPatch).length ? save() : null;
      });
      result.lead = updated ? "updated" : "skipped";
    } catch (error) {
      result.lead = "skipped";
      result.notes.push(`The lead wasn't updated: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
  if (Object.keys(opportunityPatch).length && context.opportunity) {
    try {
      const { updateOpportunityForTenant } = await import("@/lib/repositories/opportunities-postgres");
      const updated = await updateOpportunityForTenant(system as any, context.opportunity.id, opportunityPatch);
      result.opportunity = updated ? "updated" : "skipped";
    } catch (error) {
      result.opportunity = "skipped";
      result.notes.push(`The opportunity wasn't updated: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
  return result;
}
