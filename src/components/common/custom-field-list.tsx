"use client";

import { useEffect, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { fetchCached } from "@/lib/views-metadata-cache";
import { formatCustomFieldValue } from "@/components/common/custom-field-columns";
import { DescriptionList } from "@/components/common/section";
import { DynamicField } from "@/components/forms/dynamic-field";
import { Button } from "@/components/ui/button";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { formFieldType } from "@/lib/custom-field-types";
import { useAuth } from "@/providers/auth-provider";

type FieldDefinition = { id: string; key: string; label: string; type?: string; fieldType?: string; entityTypeId?: string | null; isActive?: boolean; order?: number; isRequired?: boolean; metadata?: { options?: any[] } | null };

// Kinds with an input of their own here; anything else is changed in the edit window.
const EDITABLE = new Set(["TEXT", "TEXTAREA", "LONG_TEXT", "NUMBER", "CURRENCY", "PERCENT", "DECIMAL", "SELECT", "DROPDOWN", "PICKLIST", "MULTI_SELECT", "MULTISELECT", "BOOLEAN", "CHECKBOX", "DATE", "DATETIME", "PHONE", "EMAIL", "URL"]);
const isBlank = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length);

// A record's custom fields on its Details tab: every field defined for the record type (and the
// record's own opportunity type), with "—" where the record has no value.
export function CustomFieldList({ objectType, typeId, values, className, onSave }: {
    objectType: "LEAD" | "OPPORTUNITY";
    typeId?: string | null;
    values: Record<string, unknown> | null | undefined;
    className?: string;
    // Given when the person may edit the record: each field then has its own Edit button.
    onSave?: (key: string, value: unknown) => Promise<void>;
}) {
    const { user } = useAuth();
    const [editing, setEditing] = useState<{ key: string; value: unknown } | null>(null);
    const [saving, setSaving] = useState(false);
    const listRef = useRef<HTMLDivElement>(null);
    // Opening a field puts the keyboard in it; closing it puts the keyboard back on its Edit button.
    const editingKey = editing?.key ?? null;
    const lastKey = useRef<string | null>(null);
    useEffect(() => {
        const list = listRef.current;
        if (editingKey) list?.querySelector<HTMLElement>("form input, form textarea, form button")?.focus();
        else if (lastKey.current) list?.querySelector<HTMLElement>(`[data-edit-field="${CSS.escape(lastKey.current)}"]`)?.focus();
        lastKey.current = editingKey;
    }, [editingKey]);
    const [fields, setFields] = useState<FieldDefinition[]>([]);
    useEffect(() => {
        let active = true;
        fetchCached(`custom-fields:${objectType}`, () => apiFetch<FieldDefinition[]>(`/custom-fields?objectType=${objectType}`))
            .then((rows) => { if (active) setFields(Array.isArray(rows) ? rows : []); })
            .catch(() => { if (active) setFields([]); });
        return () => { active = false; };
    }, [objectType]);

    const shown = fields
        .filter((field) => field.isActive !== false && (!field.entityTypeId || field.entityTypeId === typeId))
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    if (!shown.length) return null;

    const admin = !!(user as any)?.isTenantAdmin || !!(user as any)?.isPlatformAdmin;
    const access = user && !admin ? fieldPermissionMap(user as any, objectType === "LEAD" ? "leads" : "opportunities", typeId) : {};
    const canEdit = (field: FieldDefinition) => !!onSave && EDITABLE.has(String(field.type ?? field.fieldType).toUpperCase()) && access[field.key] !== "readonly" && access[field.key] !== "hidden";

    const save = async (field: FieldDefinition, value: unknown) => {
        if (!onSave) return;
        setSaving(true);
        try {
            await onSave(field.key, isBlank(value) ? null : value);
            toast.success(`${field.label} saved`);
            setSaving(false);
            setEditing(null);
        } catch (error: any) {
            toast.error(error?.message || `${field.label} couldn't be saved`);
        } finally {
            setSaving(false);
        }
    };

    const row = (field: FieldDefinition) => {
        const type = String(field.type ?? field.fieldType).toUpperCase();
        if (editing?.key === field.key) {
            const missing = !!field.isRequired && isBlank(editing.value);
            return (
                <form
                    className="space-y-2"
                    onSubmit={(event) => { event.preventDefault(); if (!missing && !saving) save(field, editing.value); }}
                    onKeyDown={(event) => { if (event.key === "Escape" && !saving) { event.stopPropagation(); setEditing(null); } }}
                >
                    <DynamicField
                        field={{ ...field, type: type === "PHONE" || type === "EMAIL" ? type : formFieldType(type), options: field.metadata?.options ?? [], required: !!field.isRequired } as any}
                        value={editing.value}
                        onChange={(value) => setEditing({ key: field.key, value })}
                        error={missing ? "This field can't be empty" : undefined}
                    />
                    <div className="flex flex-wrap gap-2">
                        <Button type="submit" size="sm" disabled={missing} isLoading={saving}>Save</Button>
                        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => setEditing(null)}>Cancel</Button>
                        {!field.isRequired && !isBlank(values?.[field.key]) ? <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => save(field, null)}>Clear</Button> : null}
                    </div>
                </form>
            );
        }
        const shownValue = formatCustomFieldValue(type, values?.[field.key]);
        if (!canEdit(field)) return shownValue;
        return (
            <span className="inline-flex max-w-full items-center gap-1">
                <span className="min-w-0 break-words">{shownValue || "—"}</span>
                <Button type="button" variant="ghost" size="icon-xs" data-edit-field={field.key} aria-label={`Edit ${field.label}`} title={`Edit ${field.label}`} disabled={saving || !!editing} onClick={() => setEditing({ key: field.key, value: values?.[field.key] ?? null })}><Pencil className="size-3.5 text-muted-foreground" /></Button>
            </span>
        );
    };
    return (
        <div ref={listRef} className={className}>
            <h3 className="mt-4 text-sm font-medium">Custom fields</h3>
            <DescriptionList items={shown.map((field) => ({ label: field.label, value: row(field) }))} />
        </div>
    );
}

