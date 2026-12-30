"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { DynamicField } from "@/components/forms/dynamic-field";
import { clearedNotice, useFieldRules } from "@/components/forms/use-field-rules";
import { formFieldType } from "@/lib/custom-field-types";
import type { FieldDependency, FieldRules } from "@/lib/field-rules";

// The workspace's own fields of an application, as inputs: in the window that creates one, and where a
// stage asks for some of them before an application enters it.

export type ApplicationFormField = { id: string; key: string; label: string; type: string; options?: unknown; isRequired?: boolean; entityTypeId?: string | null; rules?: FieldRules | null; dependsOn?: FieldDependency | null; readOnly?: boolean };
export type FieldValues = Record<string, unknown>;

const isBlank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length);
const optionsOf = (field: ApplicationFormField) => (Array.isArray(field.options) ? field.options : []) as any[];

/** What still has to be done before these values can be saved: a message for each field, by its key. */
export function useApplicationFieldCheck(fields: ApplicationFormField[], must: ReadonlySet<string>, programId: string | null) {
    const ruleFields = useMemo(() => fields.map((field) => ({ key: field.key, label: field.label, type: formFieldType(field.type), options: optionsOf(field), isCustom: true, rules: field.rules, dependsOn: field.dependsOn })), [fields]);
    const rules = useFieldRules("application", ruleFields, programId);
    return {
        rules,
        check(values: FieldValues, current: FieldValues = {}): Record<string, string> {
            const errors = rules.check(values, current);
            for (const field of fields) if (!field.readOnly && must.has(field.key) && isBlank(values[field.key])) errors[field.key] = "Fill this in";
            return errors;
        },
    };
}

export function ApplicationFieldInputs({ fields, must, values, current, onChange, errors, programId, disabled, columns = 2 }: {
    /** Only the ones to fill in here; a field this person may not change isn't offered. */
    fields: ApplicationFormField[];
    must: ReadonlySet<string>;
    values: FieldValues;
    /** What the application has already, for a list that depends on another field. */
    current?: FieldValues;
    onChange: (values: FieldValues) => void;
    errors: Record<string, string>;
    programId: string | null;
    disabled?: boolean;
    columns?: 1 | 2;
}) {
    const { rules } = useApplicationFieldCheck(fields, must, programId);
    // A server's answer about a value goes once the value is changed.
    const [changed, setChanged] = useState<ReadonlySet<string>>(new Set());
    const open = fields.filter((field) => !field.readOnly);
    if (!open.length) return null;
    const all = { ...current, ...values };
    const change = (field: ApplicationFormField, value: unknown) => {
        const cleared = rules.toClear(field.key, value, { ...all, [field.key]: value });
        onChange({ ...values, [field.key]: value, ...Object.fromEntries(cleared.map((child) => [child.key, null])) });
        setChanged((before) => new Set(before).add(field.key));
        if (cleared.length) toast.info(clearedNotice(cleared, field.label));
    };
    return (
        <fieldset disabled={disabled} className={columns === 2 ? "grid min-w-0 items-start gap-3 sm:grid-cols-2" : "min-w-0 space-y-3"}>
            {open.map((field) => {
                const type = field.type.toUpperCase(), offered = rules.active && field.dependsOn ? rules.choices<any>({ key: field.key, options: optionsOf(field) }, all) : null;
                return (
                    <DynamicField
                        key={field.key}
                        field={{ ...field, type: type === "PHONE" || type === "EMAIL" ? type : formFieldType(type), options: offered ? offered.options : optionsOf(field), required: must.has(field.key) } as any}
                        value={values[field.key] ?? null}
                        onChange={(value) => change(field, value)}
                        error={errors[field.key] && !(changed.has(field.key) && errors[field.key] === "Fill this in" && !isBlank(values[field.key])) ? errors[field.key] : undefined}
                        helperText={offered?.help}
                    />
                );
            })}
        </fieldset>
    );
}

/** The values to send: of the fields that are on the form, without empty ones. */
export const filledValues = (fields: ApplicationFormField[], values: FieldValues): FieldValues =>
    Object.fromEntries(fields.filter((field) => !field.readOnly && !isBlank(values[field.key])).map((field) => [field.key, values[field.key]]));
