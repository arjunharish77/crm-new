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
import { statusDisplay } from '@/lib/display/status';
import { storageGet } from '@/lib/storage';
import { pickableTypes } from '@/lib/type-choices';

interface OpportunityFormProps {
    initialData?: any;
    onSuccess?: (data: any) => void;
    onCancel?: () => void;
}

const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH'];
const LAST_TYPE_KEY = 'unnatify.opportunities.selectedTypeId';

/**
 * What a new opportunity starts with: the type last chosen on the Opportunities page (or the only one
 * the person may create), that type's first stage, and medium priority. Whatever the caller sets wins.
 */
export function newOpportunityDefaults(types: OpportunityType[], initialData: Record<string, any> | undefined, lastTypeId: string | null): Record<string, any> {
    const type = types.find((item) => item.id === initialData?.opportunityTypeId)
        ?? (initialData?.opportunityTypeId ? undefined : types.length === 1 ? types[0] : types.find((item) => item.id === lastTypeId));
    // A type that isn't offered (closed, or not theirs to create) would be saved without being seen.
    const unavailable = !type && !!initialData?.opportunityTypeId;
    return {
        priority: 'MEDIUM',
        ...initialData,
        ...(unavailable ? { opportunityTypeId: '', stageId: '' } : {}),
        ...(type ? { opportunityTypeId: type.id, stageId: initialData?.stageId || type.stages?.[0]?.id || '' } : {}),
    };
}

/**
 * Opportunity creation/edit form.
 *
 * Architecture: Stages come from the selected OpportunityType.
 * Stages are configured per OpportunityType.
 */
export function OpportunityForm({ initialData, onSuccess, onCancel }: OpportunityFormProps) {
    const [allTypes, setTypes] = useState<OpportunityType[]>([]);
    const [selectedType, setSelectedType] = useState<OpportunityType | null>(null);
    // Only the types the person may create (new) or edit (existing) are offered, and no closed ones; an
    // existing record's own type always stays in the list (21 and 27 Dec 2026).
    const { can } = useRecordAccess();
    const types = useMemo(() => {
        const action = initialData?.id ? 'edit' : 'create';
        const own = initialData?.id ? initialData.opportunityTypeId : null;
        return pickableTypes(allTypes, own).filter((type) => type.id === own || can('opportunities', action, type.id));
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
                    // Validation rules and the dropdown its choices depend on (null when none).
                    rules: field.rules ?? null,
                    dependsOn: field.dependsOn ?? null,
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
            setTypes(Array.isArray(typesResponse) ? typesResponse : []);
        }).catch(() => { if (active) setOptionsError(true); }).finally(() => { if (active) setLoadingOptions(false); });
        return () => { active = false; };
    }, [attempt]);

    // Stable until the types arrive or the record changes: the form resets when its data changes.
    const formData = useMemo(
        () => (initialData?.id ? initialData : newOpportunityDefaults(types, initialData, storageGet(LAST_TYPE_KEY))),
        [initialData, types],
    );
    useEffect(() => {
        setSelectedType(allTypes.find((type) => type.id === formData?.opportunityTypeId) ?? null);
    }, [allTypes, formData]);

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
                        <Label htmlFor="opportunity-form-type">Opportunity type *</Label>
                        <Select
                            value={hookField.value || ''}
                            onValueChange={(value) => {
                                // Ignore the hidden native select's transient empty value during reset.
                                if (!value) return;
                                hookField.onChange(value);
                                const type = types.find(t => t.id === value) || null;
                                setSelectedType(type);
                                // Auto-set first stage of the selected type
                                const firstStage = type?.stages?.[0];
                                setValue('stageId', firstStage ? firstStage.id : '');
                            }}
                        >
                            <SelectTrigger id="opportunity-form-type" aria-invalid={!!errors.opportunityTypeId} className="w-full">
                                <SelectValue placeholder="Choose a type" />
                            </SelectTrigger>
                            <SelectContent>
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
                                <SelectValue placeholder={selectedType ? "Choose a stage" : "Choose a type first"} />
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

        priority: ({ field, control, errors }: any) => (
            <Controller
                name="priority"
                control={control}
                render={({ field: hookField }) => {
                    // A saved value outside the list (an import) stays selectable, so an edit never loses it.
                    const saved = hookField.value ? String(hookField.value) : '';
                    const known = PRIORITIES.find((option) => option === saved.toUpperCase());
                    return (
                        <div className="space-y-2">
                            <Label htmlFor="opportunity-form-priority">{field.label}{field.isRequired ? ' *' : ''}</Label>
                            <Select value={known ?? saved} onValueChange={(value) => { if (value) hookField.onChange(value); }}>
                                <SelectTrigger id="opportunity-form-priority" aria-invalid={!!errors.priority} className="w-full">
                                    <SelectValue placeholder="Choose a priority" />
                                </SelectTrigger>
                                <SelectContent>
                                    {[...(saved && !known ? [saved] : []), ...PRIORITIES].map((option) => (
                                        <SelectItem key={option} value={option}>{statusDisplay('priority', option).label}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            {errors.priority && <p className="text-xs text-destructive">{errors.priority.message}</p>}
                        </div>
                    );
                }}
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
                            <Label htmlFor="opportunity-form-close-date">Expected close date</Label>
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
            initialData={formData}
            fieldOverrides={fieldOverrides as any}
            onSuccess={onSuccess}
            onCancel={onCancel}
        />
    );
}
