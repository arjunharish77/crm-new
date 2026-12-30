"use client";

import { useMemo } from "react";
import { getDisplaySettings } from "@/lib/date-format";
import { fieldPermissionMap, type FieldPermissionModule } from "@/lib/field-permission-map";
import { checkRecordValues, childrenToClear, dependentOptions, isDropdownType, type FieldDependency, type FieldRules, type RuleField } from "@/lib/field-rules";
import { useAuth } from "@/providers/auth-provider";

// What the record forms need to help before the server refuses (MH-18): the choices of a dropdown
// that depends on another, the fields to clear when that other one changes, and the messages for
// values that break a rule. The same functions the server enforces with (lib/field-rules.ts).
// Used by the record form (DynamicFormRenderer) and the one-field edit on a record page (CustomFieldList).

const MODULES: Record<string, FieldPermissionModule> = { lead: "leads", opportunity: "opportunities", activity: "activities", application: "applications" };

type FormField = { key: string; label: string; type?: string; options?: unknown; isCustom?: boolean; rules?: FieldRules | null; dependsOn?: FieldDependency | null };

const blank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

export function useFieldRules(objectName: string | undefined | null, fields: FormField[], typeId?: string | null) {
    const { user } = useAuth();
    return useMemo(() => {
        const permissionModule = MODULES[String(objectName ?? "").toLowerCase()];
        const access = user && permissionModule ? fieldPermissionMap(user as any, permissionModule, typeId) : {};
        const hidden = new Set(Object.keys(access).filter((key) => access[key] === "hidden"));
        // Fields this person can't change: never cleared by the form, never sent, so never flagged.
        const locked = new Set(Object.keys(access).filter((key) => access[key] === "hidden" || access[key] === "readonly"));
        const ruleFields: RuleField[] = fields
            .filter((field) => field.isCustom !== false && (field.rules || field.dependsOn || isDropdownType(field.type)))
            .map((field) => ({ key: field.key, label: field.label, type: String(field.type ?? "TEXT"), options: field.options, rules: field.rules ?? null, dependsOn: field.dependsOn ?? null }));
        const byKey = new Map(ruleFields.map((field) => [field.key, field]));
        const parentKeys = [...new Set(ruleFields.filter((field) => field.dependsOn).map((field) => field.dependsOn!.parentKey))];
        const active = ruleFields.some((field) => field.rules || field.dependsOn);

        return {
            /** False for a workspace that has set nothing up: the form then behaves exactly as before. */
            active,
            /** The fields other dropdowns depend on. */
            parentKeys,
            /**
             * The options to offer for this field with the form's values as they are, and a line of help when
             * the parent must be chosen first. A parent that isn't on the form, or that this person may not
             * see, leaves every option on offer (the server doesn't check it either).
             */
            choices<T>(field: { key: string; options?: T[] | null }, values: Record<string, unknown>): { options: T[]; help?: string } {
                const all = Array.isArray(field.options) ? field.options : [];
                const dependency = byKey.get(field.key)?.dependsOn;
                if (!dependency || !isDropdownType(byKey.get(field.key)?.type) || hidden.has(dependency.parentKey) || !byKey.has(dependency.parentKey)) return { options: all };
                const parentValue = values[dependency.parentKey];
                const options = dependentOptions(all as any[], dependency, parentValue) as T[];
                return { options, help: blank(parentValue) && options.length < all.length ? `Choose ${dependency.parentLabel} first to see its choices.` : undefined };
            },
            /** The fields whose value no longer fits once `parentKey` becomes `value` (fields this person can't change are left alone). */
            toClear(parentKey: string, value: unknown, values: Record<string, unknown>): RuleField[] {
                if (!parentKeys.includes(parentKey) || hidden.has(parentKey)) return [];
                return childrenToClear(ruleFields, values, parentKey, value, locked);
            },
            /** Field key -> message for the values about to be sent (`next`) that the server would refuse. */
            check(next: Record<string, unknown>, current: Record<string, unknown> | null | undefined): Record<string, string> {
                if (!active) return {};
                const sent = Object.fromEntries(Object.entries(next).filter(([key]) => !locked.has(key)));
                return checkRecordValues({ fields: ruleFields, next: sent, current: current ?? {}, hiddenKeys: hidden, now: new Date(), timeZone: getDisplaySettings().timezone });
            },
        };
    }, [user, objectName, fields, typeId]);
}

/** "Course was cleared because University changed." */
export function clearedNotice(cleared: Array<{ label: string }>, parentLabel: string) {
    const names = cleared.map((field) => field.label);
    const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
    return `${list} ${names.length > 1 ? "were" : "was"} cleared because ${parentLabel} changed.`;
}
