'use client';

import React, { useEffect, useState, useMemo } from 'react';
import { Controller } from 'react-hook-form';
import { Info } from 'lucide-react';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { DynamicFormRenderer } from '@/components/common/DynamicFormRenderer';
import { useObjectMetadata } from '@/hooks/use-object-metadata';
import { useModuleAccess } from '@/hooks/use-module-access';
import { useRecordAccess } from '@/hooks/use-record-access';
import { apiFetch } from '@/lib/api';
import { RecordPicker } from '@/components/common/record-picker';
import { useAuth } from '@/providers/auth-provider';
import { ActivityType } from '@/types/activities';
import { formFieldType } from '@/lib/custom-field-types';

interface ActivityFormProps {
    initialData?: any;
    /** `addTask`: the person asked for a task about what comes next (only offered on a new activity). */
    onSuccess?: (data: any, options: { addTask: boolean }) => void;
    onCancel?: () => void;
}

const NONE_VALUE = '__none__';
const LINK_REQUIRED_MESSAGE = 'Choose the lead or opportunity this activity is for';

function toDatetimeLocalValue(value?: string | null) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function ActivityForm({ initialData, onSuccess, onCancel }: ActivityFormProps) {
    const { user } = useAuth();
    // Mirrors the server rule (activities-postgres assertActivityLinksAllowed): users who only see
    // their own or their team's records must tie an activity to a lead or opportunity they can see.
    const rolePermissions = user?.role && typeof user.role === 'object' ? (user.role as any).permissions : null;
    const linkRequired = !!rolePermissions?.isPartnerRole || rolePermissions?.recordAccess === 'OWN' || rolePermissions?.recordAccess === 'TEAM';
    const { metadata: coreMetadata, loading: coreLoading } = useObjectMetadata('activity');
    const [loadedActivityTypes, setActivityTypes] = useState<ActivityType[]>([]);
    // Only the types the person may create (new) or edit (existing) are offered; an existing
    // activity's own type always stays in the list (21 Dec 2026).
    const { can } = useRecordAccess();
    const activityTypes = useMemo(() => {
        const action = initialData?.id ? 'edit' : 'create';
        return loadedActivityTypes.filter((type) => type.id === initialData?.typeId || can('activities', action, type.id));
    }, [loadedActivityTypes, can, initialData?.id, initialData?.typeId]);
    const [typeSpecificFields, setTypeSpecificFields] = useState<any[]>([]);
    const [selectedTypeId, setSelectedTypeId] = useState<string>(initialData?.typeId || '');
    // An activity is something that has happened; what is still to do is a task (owner, 23 Dec 2026).
    // Only an activity that already has a due date (an older follow-up) still shows it, when edited.
    const showDueDate = !!initialData?.id && !!initialData?.dueAt;
    const canUseModule = useModuleAccess();
    const offersTask = !initialData?.id && canUseModule('tasks', 'write');
    const [addTask, setAddTask] = useState(false);
    const [bootstrapError, setBootstrapError] = useState<string | null>(null);

    const fallbackMetadata = useMemo(() => ({
        name: 'activity',
        groups: [{ id: 'default', name: 'General Information' }],
        fields: [
            { id: 'activity_type_id', key: 'typeId', label: 'Activity Type', type: 'SELECT', isRequired: true, isCustom: false },
            { id: 'activity_lead_id', key: 'leadId', label: 'Lead', type: 'SELECT', isRequired: false, isCustom: false },
            { id: 'activity_opportunity_id', key: 'opportunityId', label: 'Opportunity', type: 'SELECT', isRequired: false, isCustom: false },
            { id: 'activity_outcome', key: 'outcome', label: 'Outcome', type: 'TEXT', isRequired: false, isCustom: false },
            { id: 'activity_notes', key: 'notes', label: 'Notes', type: 'TEXTAREA', isRequired: false, isCustom: false },
            { id: 'activity_due_at', key: 'dueAt', label: 'Due At', type: 'DATE', isRequired: false, isCustom: false },
        ],
    }), []);

    useEffect(() => {
        let cancelled = false;

        async function loadBootstrapData() {
            setBootstrapError(null);

            // Leads and opportunities are searched in the pickers (RecordPicker), instead of
            // preloading the first 100 of each, which hid every record after that.
            const [typesResult] = await Promise.allSettled([
                apiFetch<ActivityType[]>("/activity-types"),
            ]);

            if (cancelled) return;

            if (typesResult.status === 'fulfilled') {
                // System types (calls, sent messages, page visits, voice bots) are logged by the
                // CRM itself and can't be picked here.
                setActivityTypes(Array.isArray(typesResult.value) ? typesResult.value.filter((type) => !type.isSystem && type.isActive !== false) : []);
            } else {
                setActivityTypes([]);
                setBootstrapError("Some activity setup data could not be loaded. You can still log a basic activity.");
            }
        }

        loadBootstrapData().catch(() => {
            if (!cancelled) {
                setBootstrapError("Some activity setup data could not be loaded. You can still log a basic activity.");
            }
        });

        return () => {
            cancelled = true;
        };
    }, []);

    useEffect(() => {
        if (selectedTypeId) {
            apiFetch(`/type-custom-fields/by-type/ACTIVITY_TYPE/${selectedTypeId}`)
                .then((fields: any[]) => {
                    const transformedFields = fields.map(f => ({
                        id: f.id,
                        key: f.fieldKey,
                        label: f.fieldLabel,
                        type: formFieldType(f.fieldType),
                        isRequired: f.isRequired,
                        options: f.fieldConfig?.options || [],
                        order: f.order + 100, // Make sure they come after core fields
                        isCustom: true,
                    }));
                    setTypeSpecificFields(transformedFields);
                });
        } else {
            setTypeSpecificFields([]);
        }
    }, [selectedTypeId]);

    const mergedMetadata = useMemo(() => {
        const baseMetadata = coreMetadata || fallbackMetadata;
        if (!baseMetadata) return null;

        return {
            ...baseMetadata,
            fields: [...baseMetadata.fields.filter((field: { key: string }) => showDueDate || field.key !== 'dueAt'), ...typeSpecificFields]
        };
    }, [coreMetadata, fallbackMetadata, typeSpecificFields, showDueDate]);

    const selectedType = activityTypes.find(t => t.id === selectedTypeId);

    // The link error is set on leadId; hide it as soon as either link is chosen.
    const isLinkMissing = (errors: any, watch: any) =>
        errors?.leadId?.type === 'validate' && !watch('leadId') && !watch('opportunityId');

    const validateLinks = (values: any) =>
        linkRequired && !values.leadId && !values.opportunityId ? { leadId: LINK_REQUIRED_MESSAGE } : null;

    const fieldOverrides = {
        typeId: ({ control, errors }: any) => (
            <Controller
                name="typeId"
                control={control}
                render={({ field: hookField }) => (
                    <div className="space-y-1.5">
                        <Label htmlFor="activity-type">Activity Type *</Label>
                        <Select
                            value={hookField.value || undefined}
                            onValueChange={(value) => {
                                hookField.onChange(value);
                                setSelectedTypeId(value);
                            }}
                        >
                            <SelectTrigger id="activity-type" className="w-full" aria-invalid={!!errors.typeId}>
                                <SelectValue placeholder="Select activity type" />
                            </SelectTrigger>
                            <SelectContent>
                                {activityTypes.map((type) => (
                                    <SelectItem key={type.id} value={type.id}>
                                        <span className="flex items-center gap-2">
                                            <span
                                                className="size-3 shrink-0 rounded-full"
                                                style={{ backgroundColor: type.color || 'var(--border)' }}
                                            />
                                            {type.name}
                                        </span>
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        {errors.typeId && (
                            <p className="text-xs text-destructive">{errors.typeId.message}</p>
                        )}
                        <p className="text-xs text-muted-foreground">Calls and messages sent from the CRM are logged automatically. To record what happened on a call, use Disposition on the lead or opportunity.</p>
                        {selectedType?.defaultSLA && (
                            <div className="flex items-center gap-2 rounded-lg border border-primary/20 bg-primary/5 px-3 py-1.5 text-sm text-foreground">
                                <Info className="size-3.5 shrink-0 text-primary" />
                                SLA: {selectedType.defaultSLA} min
                            </div>
                        )}
                    </div>
                )}
            />
        ),
        outcome: ({ control }: any) => (
            <Controller
                name="outcome"
                control={control}
                render={({ field: hookField }) => (
                    <div className="space-y-1.5">
                        <Label htmlFor="activity-outcome">Outcome</Label>
                        <Select
                            value={hookField.value || NONE_VALUE}
                            onValueChange={(value) => hookField.onChange(value === NONE_VALUE ? '' : value)}
                        >
                            <SelectTrigger id="activity-outcome" className="w-full">
                                <SelectValue placeholder="Select outcome" />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value={NONE_VALUE}>None</SelectItem>
                                <SelectItem value="SUCCESS">Success</SelectItem>
                                <SelectItem value="FOLLOW_UP_NEEDED">Follow-up Needed</SelectItem>
                                <SelectItem value="NO_ANSWER">No Answer</SelectItem>
                                <SelectItem value="VOICEMAIL">Voicemail</SelectItem>
                                <SelectItem value="NOT_INTERESTED">Not Interested</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                )}
            />
        ),
        dueAt: ({ control }: any) => (
            <Controller
                name="dueAt"
                control={control}
                render={({ field: hookField }) => (
                    <div className="space-y-1.5">
                        <Label htmlFor="activity-due-at">Due Date (optional)</Label>
                        <Input
                            id="activity-due-at"
                            type="datetime-local"
                            value={toDatetimeLocalValue(hookField.value)}
                            onChange={(e) => {
                                const raw = e.target.value;
                                hookField.onChange(raw ? new Date(raw).toISOString() : null);
                            }}
                        />
                    </div>
                )}
            />
        ),
        leadId: ({ control, errors, watch }: any) => (
            <Controller
                name="leadId"
                control={control}
                render={({ field: hookField }) => (
                    <div className="space-y-1.5">
                        <Label htmlFor="activity-lead">Related Lead</Label>
                        <RecordPicker
                            id="activity-lead"
                            entity="lead"
                            value={hookField.value || null}
                            onChange={(id) => hookField.onChange(id ?? '')}
                            placeholder="Search leads"
                            invalid={isLinkMissing(errors, watch)}
                            describedBy={isLinkMissing(errors, watch) ? 'activity-link-error' : undefined}
                        />
                        {isLinkMissing(errors, watch) ? (
                            <p id="activity-link-error" className="text-xs text-destructive">{errors.leadId.message}</p>
                        ) : linkRequired ? (
                            <p className="text-xs text-muted-foreground">Choose a lead, an opportunity, or both</p>
                        ) : null}
                    </div>
                )}
            />
        ),
        opportunityId: ({ control, errors, watch }: any) => (
            <Controller
                name="opportunityId"
                control={control}
                render={({ field: hookField }) => (
                    <div className="space-y-1.5">
                        <Label htmlFor="activity-opportunity">Related Opportunity</Label>
                        <RecordPicker
                            id="activity-opportunity"
                            entity="opportunity"
                            value={hookField.value || null}
                            onChange={(id) => hookField.onChange(id ?? '')}
                            placeholder="Search opportunities"
                            invalid={isLinkMissing(errors, watch)}
                            describedBy={isLinkMissing(errors, watch) ? 'activity-link-error' : undefined}
                        />
                    </div>
                )}
            />
        )
    };

    if (coreLoading && !mergedMetadata) {
        return <p className="text-sm text-muted-foreground">Loading activity form…</p>;
    }

    return (
        <div>
            {bootstrapError && (
                <div className="mb-4 flex items-center gap-2 rounded-lg border border-status-warning bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">
                    <Info className="size-4 shrink-0" />
                    {bootstrapError}
                </div>
            )}
            <DynamicFormRenderer
                metadata={mergedMetadata}
                initialData={initialData}
                fieldOverrides={fieldOverrides as any}
                validate={validateLinks}
                onSuccess={(saved) => onSuccess?.(saved, { addTask: offersTask && addTask })}
                onCancel={onCancel}
            >
                {offersTask ? (
                    <div className="flex items-start gap-2">
                        <Checkbox id="activity-add-task" className="mt-0.5" checked={addTask} onCheckedChange={(checked) => setAddTask(checked === true)} aria-describedby="activity-add-task-hint" />
                        <div>
                            <Label htmlFor="activity-add-task">Add a task</Label>
                            <p id="activity-add-task-hint" className="text-xs text-muted-foreground">For something still to do. The task window opens once this activity is saved.</p>
                        </div>
                    </div>
                ) : null}
            </DynamicFormRenderer>
        </div>
    );
}
