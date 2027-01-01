"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import { toast } from "sonner";
import { sharedGet } from "@/lib/shared-lists";
import { fetchCached, SHORT_AGE_MS } from "@/lib/views-metadata-cache";
import { formatCustomFieldValue } from "@/components/common/custom-field-columns";
import { DescriptionList } from "@/components/common/section";
import { DynamicField } from "@/components/forms/dynamic-field";
import { clearedNotice, useFieldRules } from "@/components/forms/use-field-rules";
import { Button } from "@/components/ui/button";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { formFieldType } from "@/lib/custom-field-types";
import type { FieldDependency, FieldRules } from "@/lib/field-rules";
import { useAuth } from "@/providers/auth-provider";

type FieldDefinition = { id: string; key: string; label: string; type?: string; fieldType?: string; entityTypeId?: string | null; isActive?: boolean; order?: number; isRequired?: boolean; metadata?: { options?: any[] } | null; rules?: FieldRules | null; dependsOn?: FieldDependency | null };

// Kinds with an input of their own here; anything else is changed in the edit window.
const EDITABLE = new Set(["TEXT", "TEXTAREA", "LONG_TEXT", "NUMBER", "CURRENCY", "PERCENT", "DECIMAL", "SELECT", "DROPDOWN", "PICKLIST", "MULTI_SELECT", "MULTISELECT", "BOOLEAN", "CHECKBOX", "DATE", "DATETIME", "PHONE", "EMAIL", "URL"]);
const MODULE = { LEAD: "leads", OPPORTUNITY: "opportunities", APPLICATION: "applications" } as const;
const isBlank = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length);

// A record's custom fields on its Details tab: every field defined for the record type (and the
// record's own opportunity type), with "—" where the record has no value.
export function CustomFieldList({ objectType, typeId, values, className, title = "Custom fields", wide, onSave }: {
    objectType: "LEAD" | "OPPORTUNITY" | "APPLICATION";
    typeId?: string | null;
    values: Record<string, unknown> | null | undefined;
    className?: string;
    /** Two fields beside each other where the screen is wide enough. */
    wide?: boolean;
    /** The heading; null where the place around it has one. */
    title?: string | null;
    // Given when the person may edit the record: each field then has its own Edit button. `also`
    // holds the dependent choices (field key -> null) to clear in the same save, when the new value
    // of the field they depend on no longer offers them.
    onSave?: (key: string, value: unknown, also?: Record<string, null>) => Promise<void>;
}) {
    const { user } = useAuth();
    const [editing, setEditing] = useState<{ key: string; value: unknown } | null>(null);
    const [saving, setSaving] = useState(false);
    // The message for the value being edited when it breaks the field's rule (before the save, or the server's).
    const [problem, setProblem] = useState<string | null>(null);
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
        fetchCached(`custom-fields:${objectType}`, () => sharedGet<FieldDefinition[]>(`/custom-fields?objectType=${objectType}`), SHORT_AGE_MS)
            .then((rows) => { if (active) setFields(Array.isArray(rows) ? rows : []); })
            .catch(() => { if (active) setFields([]); });
        return () => { active = false; };
    }, [objectType]);

    const shown = useMemo(() => fields
        .filter((field) => field.isActive !== false && (!field.entityTypeId || field.entityTypeId === typeId))
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)), [fields, typeId]);
    // Dependent dropdowns and validation rules (MH-18); inactive when the workspace has set none up.
    const ruleFields = useMemo(() => shown.map((field) => ({ key: field.key, label: field.label, type: formFieldType(field.type ?? field.fieldType), options: field.metadata?.options ?? [], isCustom: true, rules: field.rules, dependsOn: field.dependsOn })), [shown]);
    const fieldRules = useFieldRules(objectType.toLowerCase(), ruleFields, typeId);
    if (!shown.length) return null;

    const admin = !!(user as any)?.isTenantAdmin || !!(user as any)?.isPlatformAdmin;
    const access = user && !admin ? fieldPermissionMap(user as any, MODULE[objectType], typeId) : {};
    const canEdit = (field: FieldDefinition) => !!onSave && EDITABLE.has(String(field.type ?? field.fieldType).toUpperCase()) && access[field.key] !== "readonly" && access[field.key] !== "hidden";

    const current = (values ?? {}) as Record<string, unknown>;
    // The dependent choices that no longer belong once this field holds `value`.
    const clearedBy = (field: FieldDefinition, value: unknown) => fieldRules.toClear(field.key, value, { ...current, [field.key]: value });

    const save = async (field: FieldDefinition, value: unknown) => {
        if (!onSave) return;
        const next = isBlank(value) ? null : value;
        const cleared = clearedBy(field, next);
        const also = Object.fromEntries(cleared.map((child) => [child.key, null]));
        // The workspace's rule for this field, before the server refuses it.
        const broken = fieldRules.check({ ...also, [field.key]: next }, current)[field.key];
        if (broken) { setProblem(broken); return; }
        setProblem(null);
        setSaving(true);
        try {
            if (cleared.length) await onSave(field.key, next, also);
            else await onSave(field.key, next);
            toast.success(`${field.label} saved`);
            if (cleared.length) toast.info(clearedNotice(cleared, field.label));
            setSaving(false);
            setEditing(null);
        } catch (error: any) {
            const refused = error?.body?.fieldErrors?.[field.key];
            if (typeof refused === "string") setProblem(refused);
            else toast.error(error?.message || `${field.label} couldn't be saved`);
        } finally {
            setSaving(false);
        }
    };

    const row = (field: FieldDefinition) => {
        const type = String(field.type ?? field.fieldType).toUpperCase();
        if (editing?.key === field.key) {
            const missing = !!field.isRequired && isBlank(editing.value);
            const all = field.metadata?.options ?? [];
            // A dropdown that depends on another offers only the choices of that one's value on this record.
            const offered = fieldRules.active && field.dependsOn ? fieldRules.choices<any>({ key: field.key, options: all }, current) : null;
            const cleared = fieldRules.active && !isBlank(editing.value) ? clearedBy(field, editing.value) : [];
            return (
                <form
                    className="space-y-2"
                    onSubmit={(event) => { event.preventDefault(); if (!missing && !saving) save(field, editing.value); }}
                    onKeyDown={(event) => { if (event.key === "Escape" && !saving) { event.stopPropagation(); setProblem(null); setEditing(null); } }}
                >
                    <DynamicField
                        field={{ ...field, type: type === "PHONE" || type === "EMAIL" ? type : formFieldType(type), options: offered ? offered.options : all, required: !!field.isRequired } as any}
                        value={editing.value}
                        onChange={(value) => { setProblem(null); setEditing({ key: field.key, value }); }}
                        error={missing ? "This field can't be empty" : problem ?? undefined}
                        helperText={cleared.length ? `Saving this clears ${cleared.map((child) => child.label).join(" and ")}, which ${cleared.length > 1 ? "don't" : "doesn't"} belong to this choice.` : offered?.help}
                        unlistedNote={offered && offered.options.length < all.length ? `(not offered for this ${field.dependsOn!.parentLabel})` : undefined}
                    />
                    <div className="flex flex-wrap gap-2">
                        <Button type="submit" size="sm" disabled={missing} isLoading={saving}>Save</Button>
                        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => { setProblem(null); setEditing(null); }}>Cancel</Button>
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
                <Button type="button" variant="ghost" size="icon-xs" data-edit-field={field.key} aria-label={`Edit ${field.label}`} title={`Edit ${field.label}`} disabled={saving || !!editing} onClick={() => { setProblem(null); setEditing({ key: field.key, value: values?.[field.key] ?? null }); }}><Pencil className="size-3.5 text-muted-foreground" /></Button>
            </span>
        );
    };
    return (
        <div ref={listRef} className={className}>
            {title ? <h3 className="mt-4 text-sm font-medium">{title}</h3> : null}
            <DescriptionList items={shown.map((field) => ({ label: field.label, value: row(field) }))} className={wide ? "xl:grid-cols-2" : undefined} />
        </div>
    );
}

