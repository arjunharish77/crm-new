'use client';

import React from 'react';
import { PhoneInput } from '@/components/common/phone-input';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { CustomFieldDefinition } from '@/types/custom-fields';
import { formatWorkspaceDateInput, formatWorkspaceDateTimeInput, workspaceDateInputToIso, workspaceDateTimeInputToIso } from '@/lib/date-format';
import { matchOptionValue, matchOptionValues } from '@/lib/option-match';
import { useLeadStatuses } from '@/hooks/use-lead-statuses';

interface DynamicFieldProps {
    field: CustomFieldDefinition;
    value: any;
    onChange: (value: any) => void;
    error?: string;
    helperText?: string;
    // Said after a dropdown's saved value that isn't among the options on offer. The form passes its own
    // words when the options were narrowed by another field's value (a dependent dropdown).
    unlistedNote?: string;
}

function optionValue(opt: any) {
    return typeof opt === 'string' ? opt : opt.value;
}

function optionLabel(opt: any) {
    return typeof opt === 'string' ? opt : opt.label;
}

// Phones show the @ keyboard and don't capitalise or correct an address.
const EMAIL_INPUT = { inputMode: 'email', autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false } as const;

export function DynamicField({ field, value, onChange, error, helperText, unlistedNote = "(not in the list)" }: DynamicFieldProps) {
    const label = `${field.label}${field.required ? ' *' : ''}`;
    const instanceId = React.useId();
    const fieldId = `dynamic-field-${instanceId}-${field.key}`;
    const messageId = `${fieldId}-message`;
    const message = error || helperText;

    if (field.type === 'PHONE' || field.key === 'phone' || field.key === 'lead.phone') {
        return <div className="min-w-0 space-y-1.5">
            <Label htmlFor={fieldId}>{label}</Label>
            <PhoneInput id={fieldId} value={value || ''} onChange={onChange} aria-invalid={!!error} aria-describedby={message ? messageId : undefined} />
            {message && <p id={messageId} className={cn('text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>}
        </div>;
    }

    const isEmail = field.type === 'EMAIL' || field.key === 'email' || field.key === 'lead.email';

    switch (field.type) {
        case 'TEXT':
            return (
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={fieldId} className="break-words">{label}</Label>
                    <Input
                        id={fieldId}
                        value={value || ''}
                        {...(isEmail ? EMAIL_INPUT : {})}
                        onChange={(e) => onChange(e.target.value)}
                        aria-invalid={!!error}
                        aria-describedby={message ? messageId : undefined}
                    />
                    {message && (
                        <p id={messageId} className={cn('break-words text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>
                    )}
                </div>
            );

        case 'TEXTAREA':
            return (
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={fieldId} className="break-words">{label}</Label>
                    <Textarea id={fieldId} rows={4} value={value || ''} onChange={(event) => onChange(event.target.value)} aria-invalid={!!error} aria-describedby={message ? messageId : undefined} />
                    {message && <p id={messageId} className={cn('break-words text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>}
                </div>
            );

        case 'NUMBER':
            return (
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={fieldId} className="break-words">{label}</Label>
                    <Input
                        id={fieldId}
                        type="number"
                        value={value !== undefined && value !== null ? value : ''}
                        onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
                        aria-invalid={!!error}
                        aria-describedby={message ? messageId : undefined}
                    />
                    {message && (
                        <p id={messageId} className={cn('break-words text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>
                    )}
                </div>
            );

        case 'DROPDOWN': {
            // A saved value is matched to its option ignoring capitals and extra spaces; one that
            // matches no option is still shown (16 Dec 2026: imported "MBA" showed as "None").
            const options: any[] = Array.isArray(field.options) ? field.options : [];
            const matched = matchOptionValue(options, value);
            const unlisted = value !== undefined && value !== null && value !== '' && matched === null ? String(value) : null;
            return (
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={fieldId} className="break-words">{label}</Label>
                    <Select value={matched ?? unlisted ?? undefined} onValueChange={onChange}>
                        <SelectTrigger id={fieldId} className="w-full" aria-invalid={!!error}
                        aria-describedby={message ? messageId : undefined}>
                            <SelectValue placeholder="None" />
                        </SelectTrigger>
                        <SelectContent>
                            {unlisted ? <SelectItem value={unlisted}>{unlisted} {unlistedNote}</SelectItem> : null}
                            {options.map((opt: any) => (
                                <SelectItem key={optionValue(opt)} value={optionValue(opt)}>
                                    {optionLabel(opt)}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    {message && (
                        <p id={messageId} className={cn('break-words text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>
                    )}
                </div>
            );
        }

        case 'LEAD_STATUS':
            return <LeadStatusField fieldId={fieldId} label={label} value={value} onChange={onChange} error={error} message={message} messageId={messageId} />;

        case 'MULTI_SELECT': {
            const multiOptions: any[] = Array.isArray(field.options) ? field.options : [];
            // Saved values matched to their options; ones that match none stay listed (and ticked).
            const selected: string[] = matchOptionValues(multiOptions, Array.isArray(value) ? value : []);
            const unlistedValues = selected.filter((item) => !multiOptions.some((opt: any) => optionValue(opt) === item));
            const toggle = (optValue: string) => {
                onChange(
                    selected.includes(optValue)
                        ? selected.filter((v) => v !== optValue)
                        : [...selected, optValue]
                );
            };
            return (
                <div className="min-w-0 space-y-1.5">
                    <Label>{label}</Label>
                    <div className={cn('space-y-2 rounded-md border p-3', error && 'border-destructive')}>
                        {unlistedValues.map((item) => (
                            <label key={`unlisted:${item}`} className="flex items-center gap-2 text-sm">
                                <Checkbox checked onCheckedChange={() => toggle(item)} />
                                {item} <span className="text-muted-foreground">(not in the list)</span>
                            </label>
                        ))}
                        {multiOptions.length > 0 ? (
                            multiOptions.map((opt: any) => {
                                const optValue = optionValue(opt);
                                return (
                                    <label key={optValue} className="flex items-center gap-2 text-sm">
                                        <Checkbox
                                            checked={selected.includes(optValue)}
                                            onCheckedChange={() => toggle(optValue)}
                                        />
                                        {optionLabel(opt)}
                                    </label>
                                );
                            })
                        ) : unlistedValues.length ? null : (
                            <p className="text-xs text-muted-foreground">No options configured</p>
                        )}
                    </div>
                    {message && (
                        <p id={messageId} className={cn('break-words text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>
                    )}
                </div>
            );
        }

        case 'BOOLEAN':
            return (
                <div className="min-w-0 space-y-1.5">
                    <label className="flex items-center gap-2 text-sm font-medium">
                        <Checkbox
                            checked={!!value}
                            onCheckedChange={(checked) => onChange(!!checked)}
                        />
                        {label}
                    </label>
                    {message && (
                        <p id={messageId} className={cn('break-words text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>
                    )}
                </div>
            );

        case 'DATE':
            return (
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={fieldId} className="break-words">{label}</Label>
                    <Input
                        id={fieldId}
                        type="date"
                        value={formatWorkspaceDateInput(value)}
                        onChange={(e) => onChange(workspaceDateInputToIso(e.target.value))}
                        aria-invalid={!!error}
                        aria-describedby={message ? messageId : undefined}
                    />
                    {message && (
                        <p id={messageId} className={cn('break-words text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>
                    )}
                </div>
            );

        case 'DATETIME':
            return (
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={fieldId} className="break-words">{label}</Label>
                    <Input
                        id={fieldId}
                        type="datetime-local"
                        value={formatWorkspaceDateTimeInput(value)}
                        onChange={(e) => onChange(workspaceDateTimeInputToIso(e.target.value))}
                        aria-invalid={!!error}
                        aria-describedby={message ? messageId : undefined}
                    />
                    {message && (
                        <p id={messageId} className={cn('break-words text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>
                    )}
                </div>
            );

        default:
            return (
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={fieldId} className="break-words">{label}</Label>
                    <Input
                        id={fieldId}
                        value={value || ''}
                        {...(isEmail ? EMAIL_INPUT : {})}
                        onChange={(e) => onChange(e.target.value)}
                        aria-invalid={!!error}
                        aria-describedby={message ? messageId : undefined}
                    />
                    {message && (
                        <p id={messageId} className={cn('break-words text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>
                    )}
                </div>
            );
    }
}

// The lead's status as the workspace's statuses (their labels), not the stored key in a text box
// (16 Dec 2026: the edit form showed "NEW" where the list shows "Prospect").
function LeadStatusField({ fieldId, label, value, onChange, error, message, messageId }: { fieldId: string; label: React.ReactNode; value: any; onChange: (value: any) => void; error?: string; message?: string; messageId: string }) {
    const { statuses } = useLeadStatuses();
    const current = value ? String(value) : '';
    const choices = statuses.filter((status) => status.isActive || status.key === current);
    const known = choices.some((status) => status.key === current);
    return (
        <div className="min-w-0 space-y-1.5">
            <Label htmlFor={fieldId} className="break-words">{label}</Label>
            <Select value={current || undefined} onValueChange={onChange}>
                <SelectTrigger id={fieldId} className="w-full" aria-invalid={!!error} aria-describedby={message ? messageId : undefined}>
                    <SelectValue placeholder="Choose a status" />
                </SelectTrigger>
                <SelectContent>
                    {current && !known ? <SelectItem value={current}>{current}</SelectItem> : null}
                    {choices.map((status) => <SelectItem key={status.key} value={status.key}>{status.label}</SelectItem>)}
                </SelectContent>
            </Select>
            {message && <p id={messageId} className={cn('break-words text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>}
        </div>
    );
}
