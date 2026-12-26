'use client';

import React, { useMemo } from "react";
import { Controller } from "react-hook-form";
import { Loader2 } from "lucide-react";
import { Lead } from "@/types/leads";
import { DynamicFormRenderer } from "@/components/common/DynamicFormRenderer";
import { DynamicField } from "@/components/forms/dynamic-field";
import { ErrorState } from "@/components/common/error-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DuplicateLeadNotice } from "@/components/leads/duplicate-lead-notice";
import { DUPLICATE_DRAFT_FIELDS } from "@/lib/lead-duplicate-check";
import { useLeadSources } from "@/components/leads/use-lead-sources";
import { PickOrType } from "@/components/records/pick-or-type";
import { useObjectMetadata } from "@/hooks/use-object-metadata";

interface LeadFormProps {
    initialData?: Partial<Lead>;
    onSuccess: (lead?: any) => void;
    onCancel: () => void;
    /** Where a new lead is saved, when not the leads list's own address (a WhatsApp chat makes the lead and links itself to it in one step). */
    saveUrl?: string;
    /**
     * The phone number is filled in by the server and can't be changed here: what to show in its place
     * (the number, or words for a person who may not see numbers) and a line saying where it comes from.
     */
    fixedPhone?: { text: string; help: string };
}

/** The phone takes the form's full width (country and number side by side); long text fields are the full-width ones. */
export function leadFormMetadata<T extends { fields?: any[] } | null>(metadata: T): T {
    if (!metadata || !Array.isArray(metadata.fields)) return metadata;
    return { ...metadata, fields: metadata.fields.map((field) => (field.key === "phone" && !field.isCustom ? { ...field, type: "TEXTAREA" } : field)) };
}

export function LeadForm({ initialData, onSuccess, onCancel, saveUrl, fixedPhone }: LeadFormProps) {
    const { metadata: fetched, loading, error, retry } = useObjectMetadata("lead");
    const metadata = useMemo(() => leadFormMetadata(fetched), [fetched]);
    const sources = useLeadSources();
    const isNew = !initialData?.id;

    if (loading && !metadata) return <div role="status" className="flex justify-center p-5"><Loader2 className="size-6 animate-spin text-primary" aria-hidden /><span className="sr-only">Loading the form</span></div>;
    if (error || !metadata) return <ErrorState description="Form fields could not be loaded." onRetry={retry} />;

    const fieldOverrides = {
        phone: ({ field, control, errors, watch }: any) => fixedPhone ? (
            <>
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor="lead-form-phone-fixed">{field.label}</Label>
                    <Input id="lead-form-phone-fixed" value={fixedPhone.text} readOnly aria-describedby="lead-form-phone-fixed-help" className="bg-muted/50" />
                    <p id="lead-form-phone-fixed-help" className="text-xs text-muted-foreground">{fixedPhone.help}</p>
                </div>
                {isNew ? <DuplicateLeadNotice draft={Object.fromEntries(DUPLICATE_DRAFT_FIELDS.map((name) => [name, watch(name)]))} /> : null}
            </>
        ) : (
            <>
                <Controller
                    name="phone"
                    control={control}
                    render={({ field: hookField }) => (
                        <DynamicField field={{ ...field, required: field.isRequired }} value={hookField.value} onChange={hookField.onChange} error={errors.phone?.message as string} />
                    )}
                />
                {isNew ? <DuplicateLeadNotice draft={Object.fromEntries(DUPLICATE_DRAFT_FIELDS.map((name) => [name, watch(name)]))} /> : null}
            </>
        ),
        // Free text with the values already in use on offer, so one source isn't spelled three ways.
        source: ({ field, control, errors }: any) => (
            <Controller
                name="source"
                control={control}
                render={({ field: hookField }) => (
                    <div className="min-w-0 space-y-1.5">
                        <Label htmlFor="lead-form-source">{field.label}{field.isRequired ? " *" : ""}</Label>
                        <PickOrType id="lead-form-source" value={hookField.value || ""} onChange={hookField.onChange} options={sources} placeholder="Choose or type a source" invalid={!!errors.source} />
                        {errors.source ? <p className="text-xs text-destructive">{errors.source.message as string}</p> : null}
                    </div>
                )}
            />
        ),
    };

    return (
        <DynamicFormRenderer
            metadata={metadata}
            initialData={initialData}
            fieldOverrides={fieldOverrides}
            saveUrl={saveUrl}
            onSuccess={onSuccess}
            onCancel={onCancel}
        />
    );
}
