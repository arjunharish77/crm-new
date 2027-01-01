import { randomUUID } from "crypto";
import type { ApplicationActor } from "@/lib/application-access";
import { auditMetadataFor, type ChangeSource } from "@/lib/change-source";
import { execute, query, type Queryable } from "@/lib/db/query";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { listCustomFieldDefinitions, loadCustomFieldValues, saveCustomFieldValues, toStoredValue, type CustomFieldDefinition } from "@/lib/repositories/custom-field-values-postgres";
import { ruleFieldsFromRows, type FieldDependency, type FieldRules, type NewOptions } from "@/lib/field-rules";
import { fieldRuleModeFor } from "@/lib/server/field-rules";
import { hideContactsInValue, restoreContactsInText } from "@/lib/server/record-privacy";

// The fields a workspace sets up for its applications: for every programme, or for one. Every read and write of
// their values by the applications code comes through here, so a field that a permission template hides, or makes
// read-only, is hidden and read-only everywhere.

type Actor = ApplicationActor & { changeSource?: ChangeSource | null; newOptions?: NewOptions };
export type ApplicationValues = Record<string, unknown>;
export type ApplicationField = Pick<CustomFieldDefinition, "id" | "key" | "label" | "type" | "options" | "isRequired" | "entityTypeId"> & { rules: FieldRules | null; dependsOn: FieldDependency | null; readOnly: boolean };

const accessOf = (user: Actor) => fieldPermissionMap(user as never, "applications");

/** The fields of a programme's applications that this person may see, in their order. Without a programme: those that hold for every one. */
export async function applicationFieldsFor(user: Actor, programId: string | null, tx?: Queryable): Promise<ApplicationField[]> {
    const access = accessOf(user);
    const fields = ruleFieldsFromRows(await listCustomFieldDefinitions(user.tenantId!, "APPLICATION", programId, tx));
    return fields.filter((field) => access[field.key] !== "hidden").map(({ id, key, label, type, options, isRequired, entityTypeId, rules, dependsOn }) => ({
        id, key, label, type, options, isRequired, entityTypeId, rules,
        // What it depends on isn't named to somebody who may not see that field.
        dependsOn: dependsOn && access[dependsOn.parentKey] !== "hidden" ? dependsOn : null, readOnly: access[key] === "readonly",
    }));
}

/** Values as this person may see them: without hidden fields, and without a number or address hidden from them. */
export function visibleApplicationValues(user: Actor, values: ApplicationValues): ApplicationValues {
    const access = accessOf(user);
    return Object.fromEntries(Object.entries(values).filter(([key]) => access[key] !== "hidden").map(([key, value]) => [key, hideContactsInValue(user as never, value)]));
}

/** The rows with `customFields`, as this person may see them. */
export async function withApplicationValues<T extends { id: string }>(user: Actor, rows: T[], tx?: Queryable): Promise<Array<T & { customFields: ApplicationValues }>> {
    const values = await loadCustomFieldValues(user.tenantId!, "APPLICATION", rows.map((row) => row.id), tx);
    return rows.map((row) => ({ ...row, customFields: visibleApplicationValues(user, values.get(row.id) ?? {}) }));
}

export type ApplicationValueChange = { before: ApplicationValues; after: ApplicationValues; changed: string[] };

/**
 * Saves values for one application and says what changed. Fields this person may not change are left out, as
 * for leads. `free`: the CRM writes for itself (a portal's answers, an automation), without the workspace's rules
 * and without anybody's field rights. The caller holds the application's lock and writes the history.
 */
export async function writeApplicationValues(user: Actor, application: { id: string; programId: string }, input: ApplicationValues | null | undefined, tx: Queryable, options: { free?: boolean; skipInvalid?: boolean; holdPairs?: boolean } = {}): Promise<ApplicationValueChange> {
    const none = { before: {}, after: {}, changed: [] };
    if (!input || !Object.keys(input).length) return none;
    const read = async () => (await loadCustomFieldValues(user.tenantId!, "APPLICATION", [application.id], tx)).get(application.id) ?? {};
    const was = await read();
    const access = options.free ? {} : accessOf(user);
    const values = Object.fromEntries(Object.entries(input).filter(([key]) => access[key] !== "hidden" && access[key] !== "readonly")
        .map(([key, value]) => [key, !options.free && typeof value === "string" && typeof was[key] === "string" ? restoreContactsInText(user as never, was[key] as string, value) : value]));
    await saveCustomFieldValues(user.tenantId!, "APPLICATION", application.id, application.programId, values, tx, {
        skipInvalid: options.skipInvalid, rules: options.free ? { enforce: false } : fieldRuleModeFor(user as never, "applications", null, { holdPairs: options.holdPairs }),
    });
    const now = await read();
    const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((key) => JSON.stringify(was[key] ?? null) !== JSON.stringify(now[key] ?? null));
    const only = (from: ApplicationValues) => Object.fromEntries(changed.map((key) => [key, from[key] ?? null]));
    return { before: only(was), after: only(now), changed };
}

/** One entry in the application's history. `before` and `after` hold only what changed. */
export async function auditApplicationChange(user: Actor, applicationId: string, before: Record<string, unknown>, after: Record<string, unknown>, tx: Queryable, more: Record<string, unknown> = {}) {
    await execute(`insert into "AuditLog" (id,"tenantId","userId",action,"entityType","entityId",before,after,metadata,"createdAt") values ($1,$2,$3,'UPDATE','APPLICATION',$4,$5,$6,$7,now())`,
        [randomUUID(), user.tenantId, user.id, applicationId, JSON.stringify(before), JSON.stringify(after), JSON.stringify({ ...more, ...auditMetadataFor(user) })], tx);
}

const isEmpty = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length);

/** The names of the fields a stage asks for that this application doesn't have. A field that is gone, switched off or of another programme asks for nothing. */
export async function missingStageFields(tenantId: string, application: { id: string; programId: string }, requiredFieldIds: unknown, tx?: Queryable): Promise<Array<{ key: string; label: string }>> {
    const wanted = new Set(Array.isArray(requiredFieldIds) ? requiredFieldIds.map(String) : []);
    if (!wanted.size) return [];
    const fields = (await listCustomFieldDefinitions(tenantId, "APPLICATION", application.programId, tx)).filter((field) => wanted.has(field.id));
    if (!fields.length) return [];
    const values = (await loadCustomFieldValues(tenantId, "APPLICATION", [application.id], tx)).get(application.id) ?? {};
    return fields.filter((field) => isEmpty(values[field.key])).map(({ key, label }) => ({ key, label }));
}

/** Refuses ids that aren't fields of this programme's applications (the stage's "Fields that must be filled in"). */
export async function cleanStageFields(tenantId: string, programId: string, input: unknown): Promise<string[]> {
    const ids = [...new Set((Array.isArray(input) ? input : []).map(String))].slice(0, 50);
    if (!ids.length) return [];
    const known = new Set((await listCustomFieldDefinitions(tenantId, "APPLICATION", programId)).map((field) => field.id));
    return ids.filter((id) => known.has(id));
}

/** Labels of the application fields, by key, whatever their programme: for column headings of a file. */
export async function applicationFieldLabels(user: Actor): Promise<Array<{ key: string; label: string; type: string }>> {
    const access = accessOf(user);
    const rows = await query<{ key: string; label: string; type: string }>(`select fd.key,fd.label,fd.type from "FieldDefinition" fd join "ObjectDefinition" od on od.id=fd."objectId" and od."tenantId"=fd."tenantId"
        where fd."tenantId"=$1 and od.name='application' and fd."isCustom" and fd."isActive" and fd."deletedAt" is null order by fd."order",fd."createdAt"`, [user.tenantId]);
    return rows.filter((row) => access[row.key] !== "hidden");
}

/** The checked values of new applications from a file, in one go. */
export async function insertImportedValues(tenantId: string, records: Array<{ id: string; programId: string; values: ApplicationValues }>, tx: Queryable) {
    const filled = records.filter((record) => Object.keys(record.values).length);
    if (!filled.length) return;
    const definitions = new Map<string, CustomFieldDefinition[]>();
    const rows: Array<Record<string, unknown>> = [];
    for (const { id, programId, values } of filled) {
        if (!definitions.has(programId)) definitions.set(programId, await listCustomFieldDefinitions(tenantId, "APPLICATION", programId, tx));
        for (const field of definitions.get(programId)!) {
            const stored = field.key in values ? toStoredValue(field.type, values[field.key], { phoneCountry: undefined }) : null;
            if (stored) rows.push({ id: randomUUID(), field: field.id, record: id, ...stored, valueJson: typeof stored.valueJson === "string" ? JSON.parse(stored.valueJson) : stored.valueJson });
        }
    }
    await execute(`insert into "CustomFieldValue" (id,"tenantId","objectType","fieldDefinitionId","recordId","valueString","valueNumber","valueBoolean","valueDate","valueJson","createdAt","updatedAt")
        select r.id,$2,'APPLICATION',r.field,r.record,r."valueString",r."valueNumber",r."valueBoolean",r."valueDate",r."valueJson",now(),now()
        from jsonb_to_recordset($1::jsonb) as r(id text, field text, record text, "valueString" text, "valueNumber" float8, "valueBoolean" boolean, "valueDate" timestamptz, "valueJson" jsonb)`, [JSON.stringify(rows), tenantId], tx);
}
