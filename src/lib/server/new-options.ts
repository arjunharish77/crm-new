import { randomUUID } from "crypto";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import type { ChangeSource } from "@/lib/change-source";
import { optionNames, type NewOption, type NewOptions } from "@/lib/field-rules";
import { keepArrivedOptions, mergeNewOptions, parentsFirst, type OptionTies } from "@/lib/new-options";
import { addsNewValues, MOST_OPTIONS, optionValueOf } from "@/lib/option-match";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { createUserNotification } from "@/lib/server/notifications";

// Dropdowns that add new values by themselves (owner, 1 Jan 2027). Who may add is said in one place per way in: an
// entrance for other systems or a file puts an empty list on its actor (`newOptions: []`); the save of the custom values
// writes down what the dropdown didn't have; and after everything is saved the entrance calls addNewOptions. Without that
// list nothing is ever added: not from a screen, a form, a portal, an AI app, a bulk change, a voice bot or an automation.

type Actor = { id: string; tenantId?: string | null; changeSource?: ChangeSource | null; newOptions?: NewOptions };
type FieldRow = { id: string; key: string; label: string; type: string; options: unknown; isRequired: boolean; addNewValues: boolean; optionsFullAt: string | null };
const FIELD = `id, key, label, type, options, "isRequired", "addNewValues", "optionsFullAt"`;

/** One line in a field's history: how the field is from now on. */
export async function writeFieldVersion(tenantId: string, fieldId: string, changedBy: string, note: string, client: Queryable) {
  await execute(
    `insert into "FieldDefinitionVersion" (id, "tenantId", "fieldDefinitionId", version, snapshot, "changedBy", "changeNote")
     select $3, fd."tenantId", fd.id, coalesce((select max(v.version) from "FieldDefinitionVersion" v where v."tenantId" = $1 and v."fieldDefinitionId" = $2), 0) + 1,
            jsonb_build_object('key', fd.key, 'label', fd.label, 'type', fd.type, 'options', fd.options, 'isRequired', fd."isRequired", 'addNewValues', fd."addNewValues",
              'dependsOn', (select jsonb_build_object('parentId', d."sourceFieldId", 'optionParents', d.condition -> 'optionParents') from "FieldDependencyRule" d where d."tenantId" = $1 and d."targetFieldId" = fd.id and d.action = 'FILTER_OPTIONS' limit 1)),
            $4, $5
       from "FieldDefinition" fd where fd."tenantId" = $1 and fd.id = $2`, [tenantId, fieldId, randomUUID(), changedBy, note.slice(0, 500)], client);
}

/**
 * Adds what the saves noted, all of one field together, and empties the list. Call it after the records are committed.
 * Never throws: the records are saved, and the next lead with the same value tries again.
 */
export async function addNewOptions(actor: Actor): Promise<void> {
  const noted = actor.newOptions?.splice(0) ?? [], { tenantId } = actor;
  if (!noted.length || !tenantId) return;
  const byField = new Map<string, NewOption[]>();
  for (const item of noted) byField.set(item.fieldId, [...(byField.get(item.fieldId) ?? []), item]);
  const run = async () => {
    const parents = new Map<string, string>();
    try { if (byField.size > 1) for (const rule of await query<{ id: string; parentId: string }>(`select "targetFieldId" as id, "sourceFieldId" as "parentId" from "FieldDependencyRule" where "tenantId" = $1 and action = 'FILTER_OPTIONS'`, [tenantId])) parents.set(rule.id, rule.parentId); }
    catch (error) { logEvent("error", "new_options_failed", { tenantId, error: errorDetail(error) }); }
    for (const fieldId of parentsFirst([...byField.keys()], (id) => parents.get(id))) {
      try { await addToField(actor as Actor & { tenantId: string }, fieldId, byField.get(fieldId)!); }
      catch (error) { logEvent("error", "new_options_failed", { tenantId, fieldId, error: errorDetail(error) }); }
    }
  };
  if (getTenantContext()?.tenantId === tenantId) await run();
  else await runWithTenantContext({ tenantId, userId: actor.id, roleId: null }, run);
}

async function addToField(actor: Actor & { tenantId: string }, fieldId: string, items: NewOption[]) {
  const { tenantId } = actor;
  const full = await withTransaction({ id: actor.id, tenantId }, async (tx): Promise<{ label: string } | null> => {
    const parentId = (await queryOne<{ id: string }>(`select "sourceFieldId" as id from "FieldDependencyRule" where "tenantId" = $1 and "targetFieldId" = $2 and action = 'FILTER_OPTIONS' limit 1`, [tenantId, fieldId], tx))?.id ?? null;
    // Both fields stay as they are until this is done; an admin's save takes the same lock.
    const rows = await query<FieldRow>(`select ${FIELD} from "FieldDefinition" where "tenantId" = $1 and id = any($2::text[]) and "deletedAt" is null order by id for update`, [tenantId, parentId ? [fieldId, parentId] : [fieldId]], tx);
    const field = rows.find((row) => row.id === fieldId), parent = rows.find((row) => row.id === parentId);
    if (!field || !addsNewValues(field)) return null;
    const rule = parent ? await queryOne<{ id: string; condition: { optionParents?: OptionTies } | null }>(`select id, condition from "FieldDependencyRule" where "tenantId" = $1 and "targetFieldId" = $2 and "sourceFieldId" = $3 and action = 'FILTER_OPTIONS' for update`, [tenantId, fieldId, parentId], tx) : null;
    const { options, ties, added, tied, noRoom } = mergeNewOptions({ options: field.options, ties: rule ? rule.condition?.optionParents ?? {} : null, parentOptions: parent?.options }, items);
    const tell = noRoom && !field.optionsFullAt, room = options.length < MOST_OPTIONS;
    if (added.length || tell || (room && field.optionsFullAt)) await execute(`update "FieldDefinition" set options = $3::jsonb, "optionsFullAt" = case when $4 then now() when $5 then null else "optionsFullAt" end, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, fieldId, jsonbParam(options), noRoom && !field.optionsFullAt, room], tx);
    if (added.length || tied.length) {
      if (rule) await execute(`update "FieldDependencyRule" set condition = $3::jsonb where "tenantId" = $1 and id = $2`, [tenantId, rule.id, jsonbParam({ ...rule.condition, optionParents: ties })], tx);
      await writeFieldVersion(tenantId, fieldId, actor.id, added.length ? "New values came in and were added" : "A value came in under another choice", tx);
      await writeAuditRow(actor as AuditWriter, { action: "UPDATE", entityType: "CUSTOM_FIELD", entityId: fieldId, before: { options: optionNames(field.options) }, after: { options: optionNames(options) }, extraMetadata: { fieldKey: field.key, fieldLabel: field.label, added, ...(tied.length ? { offeredUnderMore: tied } : {}), byThemselves: true } }, tx);
    }
    return tell ? { label: field.label } : null;
  });
  if (!full) return;
  const admins = await query<{ id: string }>(`select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u."deletedAt" is null and u.status = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`, [tenantId]);
  for (const { id } of admins) await createUserNotification({
    tenantId, userId: id, title: "A dropdown is full", data: { type: "DROPDOWN_FULL", link: "/dashboard/settings/data/fields" },
    message: `“${full.label}” has ${MOST_OPTIONS} options, so new values that come in aren't added any more. They are still saved with their records. Delete options nobody needs, or switch off adding.`,
  }).catch(() => undefined);
}

/** The fields' settings a save can change here, as they are now (the row is locked by the caller). */
type Settings = { type: string; options: unknown; addNewValues: boolean; optionsFullAt: string | null };
const settingsOf = (tenantId: string, fieldId: string, client: Queryable) => queryOne<Settings>(`select type, options, "addNewValues", "optionsFullAt" from "FieldDefinition" where "tenantId" = $1 and id = $2`, [tenantId, fieldId], client);

/**
 * An admin's save of a field whose row is locked: options that came in after their page was opened (`input.knownOptions`:
 * the list it had) stay, under the values they came with. Gives the save as it is to be made.
 */
export async function withArrivedOptions(tenantId: string, fieldId: string, input: Record<string, unknown>, client: Queryable): Promise<{ before: Settings | null; input: Record<string, unknown> }> {
  const before = (await settingsOf(tenantId, fieldId, client)) ?? null;
  if (!before || !Array.isArray(input.options)) return { before, input };
  const { options, arrived } = keepArrivedOptions(before.options, input.knownOptions, input.options);
  if (!arrived.length) return { before, input };
  const wanted = input.dependsOn && typeof input.dependsOn === "object" ? (input.dependsOn as { parentId?: unknown; optionParents?: OptionTies }) : null;
  const rule = wanted?.parentId ? await queryOne<{ condition: { optionParents?: OptionTies } | null }>(`select condition from "FieldDependencyRule" where "tenantId" = $1 and "targetFieldId" = $2 and "sourceFieldId" = $3 and action = 'FILTER_OPTIONS' limit 1`, [tenantId, fieldId, wanted.parentId], client) : null;
  const ties = Object.fromEntries(arrived.map(optionValueOf).flatMap((name) => (rule?.condition?.optionParents?.[name] ? [[name, rule.condition.optionParents[name]]] : [])));
  return { before, input: { ...input, options, ...(wanted && Object.keys(ties).length ? { dependsOn: { ...wanted, optionParents: { ...ties, ...wanted.optionParents } } } : {}) } };
}

/** After that save: room in the list again clears the notice, and a change of the options or the switch goes into the field's history and the audit log. */
export async function noteOptionsSaved(user: AuditWriter & { id: string }, tenantId: string, field: { id: string; key: string; label: string }, before: Settings | null, client: Queryable) {
  const after = await settingsOf(tenantId, field.id, client);
  if (!after) return;
  const names = (row: Settings | null) => optionNames(row?.options);
  if (after.optionsFullAt && names(after).length < MOST_OPTIONS) await execute(`update "FieldDefinition" set "optionsFullAt" = null where "tenantId" = $1 and id = $2`, [tenantId, field.id], client);
  const switched = after.addNewValues !== (before?.addNewValues ?? false);
  // A new field is written down only when it takes new values: its options are in its own row.
  if (!switched && (!before || JSON.stringify(names(before)) === JSON.stringify(names(after)))) return;
  await writeFieldVersion(tenantId, field.id, user.id, switched ? (after.addNewValues ? "Adds new values by itself from now on" : "Doesn't add new values by itself any more") : "The options were changed", client);
  const shown = (row: Settings | null) => ({ addNewValues: row?.addNewValues ?? false, options: names(row) });
  await writeAuditRow(user, { action: "UPDATE", entityType: "CUSTOM_FIELD", entityId: field.id, before: shown(before), after: shown(after), extraMetadata: { fieldKey: field.key, fieldLabel: field.label } }, client);
}
