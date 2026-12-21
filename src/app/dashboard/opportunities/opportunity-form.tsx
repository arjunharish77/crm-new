'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Controller } from 'react-hook-form';
import { DynamicFormRenderer } from '@/components/common/DynamicFormRenderer';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { ErrorState } from '@/components/common/error-state';
import { apiFetch } from '@/lib/api';
import { formatWorkspaceDateInput, workspaceDateInputToIso } from '@/lib/date-format';
import { RecordPicker } from '@/components/common/record-picker';
import { OpportunityType, StageDefinition } from '@/types/opportunities';
import { useObjectMetadata } from '@/hooks/use-object-metadata';
import { formFieldType } from '@/lib/custom-field-types';
import { useRecordAccess } from '@/hooks/use-record-access';

interface OpportunityFormProps {
    initialData?: any;
    onSuccess?: (data: any) => void;
    onCancel?: () => void;
}

// Radix Select doesn't allow an empty string as an item value, so "no
// selection" is represented with this sentinel and translated back to "" at
// the react-hook-form boundary.
const NONE_VALUE = '__none__';

/**
 * Opportunity creation/edit form.
 *
 * Architecture: Stages come from the selected OpportunityType.
 * Stages are configured per OpportunityType.
 */
export function OpportunityForm({ initialData, onSuccess, onCancel }: OpportunityFormProps) {
    const [allTypes, setTypes] = useState<OpportunityType[]>([]);
    const [selectedType, setSelectedType] = useState<OpportunityType | null>(null);
    // Only the types the person may create (new) or edit (existing) are offered; an existing
    // record's own type always stays in the list (21 Dec 2026).
    const { can } = useRecordAccess();
    const types = useMemo(() => {
        const action = initialData?.id ? 'edit' : 'create';
        return allTypes.filter((type) => type.id === initialData?.opportunityTypeId || can('opportunities', action, type.id));
    }, [allTypes, can, initialData?.id, initialData?.opportunityTypeId]);

    // The form's fields: built-in and workspace custom fields, plus the chosen type's own fields.
    const { metadata: baseMetadata, loading: metadataLoading, error: metadataError, retry: retryMetadata } = useObjectMetadata('opportunity');
    const [typeFields, setTypeFields] = useState<any[]>([]);
    useEffect(() => {
        if (!selectedType?.id) { setTypeFields([]); return; }
        let active = true;
        apiFetch<any[]>(`/type-custom-fields/by-type/OPPORTUNITY_TYPE/${selectedType.id}`)
            .then((fields) => {
                if (!active) return;
                setTypeFields((Array.isArray(fields) ? fields : []).map((field) => ({
                    id: field.id,
                    key: field.fieldKey,
                    label: field.fieldLabel,
                    type: formFieldType(field.fieldType),
                    isRequired: field.isRequired,
                    options: field.fieldConfig?.options || [],
                    isCustom: true,
                })));
            })
            .catch(() => { if (active) setTypeFields([]); });
        return () => { active = false; };
    }, [selectedType?.id]);
    const metadata = useMemo(() => {
        if (!baseMetadata) return null;
        const known = new Set(baseMetadata.fields.map((field: any) => field.key));
        return { ...baseMetadata, fields: [...baseMetadata.fields, ...typeFields.filter((field) => !known.has(field.key))] };
    }, [baseMetadata, typeFields]);

    const [loadingOptions, setLoadingOptions] = useState(true);
    const [optionsError, setOptionsError] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let active = true;
        setLoadingOptions(true);
        setOptionsError(false);
        apiFetch<OpportunityType[]>('/opportunity-types').then((typesResponse) => {
            if (!active) return;
            const typesData = Array.isArray(typesResponse) ? typesResponse : [];
            setTypes(typesData);

            // Pre-select the type if editing
            if (initialData?.opportunityTypeId) {
                setSelectedType(typesData.find(x => x.id === initialData.opportunityTypeId) || null);
            }
        }).catch(() => { if (active) setOptionsError(true); }).finally(() => { if (active) setLoadingOptions(false); });
        return () => { active = false; };
    }, [initialData, attempt]);

    const fieldOverrides = {
        // Lead: searched on the server, so a preselected lead shows by name even when it isn't
        // among the newest records.
        leadId: ({ control, errors }: any) => (
            <Controller
                name="leadId"
                control={control}
                render={({ field: hookField }) => (
                    <div className="space-y-2">
                        <Label htmlFor="opportunity-form-lead">Lead *</Label>
                        <RecordPicker
                            id="opportunity-form-lead"
                            entity="lead"
                            value={hookField.value || null}
                            onChange={(id) => hookField.onChange(id ?? '')}
                            allowClear={false}
                            placeholder="Search for a lead"
                            invalid={!!errors.leadId}
                            describedBy={errors.leadId ? 'opportunity-form-lead-error' : undefined}
                        />
                        {errors.leadId && <p id="opportunity-form-lead-error" className="text-xs text-destructive">{errors.leadId.message}</p>}
                    </div>
                )}
            />
        ),

        // Opportunity Type selector — drives available stages
        opportunityTypeId: ({ control, errors, setValue }: any) => (
            <Controller
                name="opportunityTypeId"
                control={control}
                render={({ field: hookField }) => (
                    <div className="space-y-2">
                        <Label htmlFor="opportunity-form-type">Opportunity Type *</Label>
                        <Select
                            value={hookField.value || NONE_VALUE}
                            onValueChange={(value) => {
                                // Ignore the hidden native select's transient empty value during reset.
                                // Clearing a type is an explicit selection of the None option.
                                if (!value) return;
                                const nextValue = value === NONE_VALUE ? '' : value;
                                hookField.onChange(nextValue);
                                const type = types.find(t => t.id === nextValue) || null;
                                setSelectedType(type);
                                // Auto-set first stage of the selected type
                                const firstStage = type?.stages?.[0];
                                setValue('stageId', firstStage ? firstStage.id : '');
                            }}
                        >
                            <SelectTrigger id="opportunity-form-type" aria-invalid={!!errors.opportunityTypeId} className="w-full">
                                <SelectValue placeholder="Select a type" />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value={NONE_VALUE}>None</SelectItem>
                                {types.map(t => (
                                    <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        {errors.opportunityTypeId && <p className="text-xs text-destructive">{errors.opportunityTypeId.message}</p>}
                    </div>
                )}
            />
        ),

        // Stage selector — shows stages from selected OpportunityType
        stageId: ({ control, errors }: any) => (
            <Controller
                name="stageId"
                control={control}
                render={({ field: hookField }) => (
                    <div className="space-y-2">
                        <Label htmlFor="opportunity-form-stage">Stage</Label>
                        <Select
                            value={hookField.value || undefined}
                            onValueChange={(value) => { if (value) hookField.onChange(value); }}
                            disabled={!selectedType}
                        >
                            <SelectTrigger id="opportunity-form-stage" aria-invalid={!!errors.stageId} className="w-full">
                                <SelectValue placeholder="Select a stage" />
                            </SelectTrigger>
                            <SelectContent>
                                {(selectedType?.stages || []).map((s: StageDefinition) => (
                                    <SelectItem key={s.id} value={s.id}>
                                        {s.label || s.name}
                                        {s.probability != null ? ` (${s.probability}%)` : ''}
                                        {s.isWon ? ' ✓ Won' : s.isClosed ? ' ✗ Closed' : ''}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        {errors.stageId && <p className="text-xs text-destructive">{errors.stageId.message}</p>}
                    </div>
                )}
            />
        ),

        // Expected close date picker — plain shadcn-styled date input, no
        // calendar-popover component exists in this repo yet.
        expectedCloseDate: ({ control, errors }: any) => (
            <Controller
                name="expectedCloseDate"
                control={control}
                render={({ field: hookField }) => {
                    const inputValue = formatWorkspaceDateInput(hookField.value);

                    return (
                        <div className="space-y-2">
                            <Label htmlFor="opportunity-form-close-date">Expected Close Date</Label>
                            <Input id="opportunity-form-close-date"
                                type="date"
                                value={inputValue}
                                aria-invalid={!!errors.expectedCloseDate}
                                onChange={(e) => {
                                    const value = e.target.value;
                                    hookField.onChange(workspaceDateInputToIso(value));
                                }}
                            />
                            {errors.expectedCloseDate && (
                                <p className="text-xs text-destructive">{errors.expectedCloseDate.message}</p>
                            )}
                        </div>
                    );
                }}
            />
        ),
    };

    if (loadingOptions || (metadataLoading && !metadata)) return <p role="status" className="text-sm text-muted-foreground">Loading opportunity options…</p>;
    if (optionsError) return <ErrorState description="Opportunity types could not be loaded." onRetry={() => setAttempt(value => value + 1)} />;
    if (metadataError || !metadata) return <ErrorState description="The opportunity form could not be loaded." onRetry={retryMetadata} />;

    return (
        <DynamicFormRenderer
            metadata={metadata}
            initialData={initialData}
            fieldOverrides={fieldOverrides as any}
            onSuccess={onSuccess}
            onCancel={onCancel}
        />
    );
}
