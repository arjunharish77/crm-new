import { apiFetch } from "@/lib/api";
import { sharedGet } from "@/lib/shared-lists";
import { fieldPermissionMap, type FieldPermissionModule, type FieldPermissionUser } from "@/lib/field-permission-map";
import type { FormFieldLike } from "@/lib/forms/form-schema";
import { formLinkedModules, type FormPlacement, type FormRecordContext, type LinkedRecord, type LinkedRecords, type RecordFieldDefinition, type RecordModule } from "@/lib/forms/record-answers";
import { fetchCached, SHORT_AGE_MS } from "@/lib/views-metadata-cache";

export const RECORD_PATHS: Record<RecordModule, string> = { lead: "/leads", opportunity: "/opportunities", activity: "/activities" };
const PERMISSION_MODULES: Record<RecordModule, FieldPermissionModule> = { lead: "leads", opportunity: "opportunities", activity: "activities" };

// The records a form is filled in on, as they are now and as this person may see them (hidden fields are
// left out by the server), with the custom fields of their type and this person's permissions for them.
// Only the records this form asks about are read. An opportunity's page holds a short version of its lead
// without custom fields, so the lead is read for itself. An activity has no address of its own: `entityData`,
// the row it was opened from, is used.
export async function loadLinkedRecords(input: {
    fields: FormFieldLike[];
    placement: FormPlacement;
    context: FormRecordContext;
    entityData?: Record<string, unknown> | null;
    user: FieldPermissionUser | null | undefined;
    can: (module: FieldPermissionModule, action: "edit", typeId?: string | null) => boolean;
}): Promise<LinkedRecords> {
    const ids: Record<RecordModule, string | null | undefined> = { lead: input.context.leadId, opportunity: input.context.opportunityId, activity: input.context.activityId };
    const read = async (module: RecordModule): Promise<LinkedRecord | null> => {
        const id = ids[module]!;
        const objectType = module.toUpperCase();
        const values = module === "activity"
            ? input.entityData ?? null
            : await apiFetch<Record<string, unknown>>(`${RECORD_PATHS[module]}/${id}`).catch((error: { status?: number }) => {
                if (error?.status === 403 || error?.status === 404) return null;
                throw error;
            });
        if (!values) return null;
        const fields = await fetchCached(`custom-fields:${objectType}`, () => sharedGet<RecordFieldDefinition[]>(`/custom-fields?objectType=${objectType}`), SHORT_AGE_MS);
        const typeId = (module === "opportunity" ? values.opportunityTypeId : module === "activity" ? values.typeId : null) as string | null | undefined;
        return {
            id, values,
            fields: Array.isArray(fields) ? fields : [],
            access: input.user ? fieldPermissionMap(input.user, PERMISSION_MODULES[module], typeId ?? null) : {},
            canEdit: input.can(PERMISSION_MODULES[module], "edit", typeId ?? null),
        };
    };
    const modules = formLinkedModules(input.fields, input.placement, input.context);
    const records = await Promise.all(modules.map(read));
    return Object.fromEntries(modules.map((module, index) => [module, records[index]]));
}
