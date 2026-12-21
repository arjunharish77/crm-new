'use client';

import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';

interface ColorPickerProps {
    value: string;
    onChange: (color: string) => void;
    /** Also offer a "Custom colour" hex field (#rrggbb), e.g. for email brand colours (TB-15, 21 Dec 2026). */
    allowCustom?: boolean;
    /** Accessible name of the trigger, e.g. "Button colour". */
    label?: string;
    id?: string;
    invalid?: boolean;
    describedBy?: string;
}

// Material Design inspired color palette
const COLOR_PALETTE = [
    // Blues
    '#3b82f6', '#2563eb', '#1d4ed8', '#1e40af',
    // Greens
    '#10b981', '#059669', '#047857', '#065f46',
    // Reds
    '#ef4444', '#dc2626', '#b91c1c', '#991b1b',
    // Oranges
    '#f97316', '#ea580c', '#c2410c', '#9a3412',
    // Purples
    '#a855f7', '#9333ea', '#7e22ce', '#6b21a8',
    // Pinks
    '#ec4899', '#db2777', '#be185d', '#9d174d',
    // Teals
    '#14b8a6', '#0d9488', '#0f766e', '#115e59',
    // Indigos
    '#6366f1', '#4f46e5', '#4338ca', '#3730a3',
    // Grays
    '#64748b', '#475569', '#334155', '#1e293b',
];

const HEX = /^#[0-9a-fA-F]{6}$/;

export function ColorPicker({ value, onChange, allowCustom = false, label, id, invalid, describedBy }: ColorPickerProps) {
    const customId = useId();
    const [custom, setCustom] = useState(value);
    useEffect(() => setCustom(value), [value]);
    const customValid = HEX.test(custom);
    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button id={id} type="button" variant="outline" className="w-full justify-start gap-2" aria-label={label ? `${label}: ${value}` : undefined} aria-invalid={invalid || undefined} aria-describedby={describedBy}>
                    <div
                        className="h-4 w-4 rounded border"
                        style={{ backgroundColor: HEX.test(value) ? value : 'transparent' }}
                    />
                    <span className="font-mono text-xs">{value}</span>
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-64 p-3" align="start">
                <div className="space-y-2">
                    <p className="text-sm font-medium">Select color</p>
                    <div className="grid grid-cols-8 gap-2">
                        {COLOR_PALETTE.map((color) => (
                            <button
                                key={color}
                                type="button"
                                aria-label={color}
                                aria-pressed={value === color}
                                onClick={() => onChange(color)}
                                className={cn(
                                    'h-8 w-8 rounded border-2 transition-all hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                                    value === color ? 'border-foreground' : 'border-transparent'
                                )}
                                style={{ backgroundColor: color }}
                                title={color}
                            >
                                {value === color && (
                                    <Check className="h-4 w-4 mx-auto text-white drop-shadow" />
                                )}
                            </button>
                        ))}
                    </div>
                    {allowCustom ? (
                        <div className="space-y-1 border-t pt-2">
                            <label htmlFor={customId} className="text-xs font-medium">Custom colour</label>
                            <div className="flex items-center gap-2">
                                <span className="h-8 w-8 shrink-0 rounded border" style={{ backgroundColor: customValid ? custom : 'transparent' }} aria-hidden />
                                <Input
                                    id={customId}
                                    value={custom}
                                    maxLength={7}
                                    placeholder="#1a2b3c"
                                    aria-invalid={!customValid}
                                    className="font-mono text-xs"
                                    onChange={(event) => {
                                        const next = event.target.value.trim();
                                        setCustom(next);
                                        if (HEX.test(next)) onChange(next);
                                    }}
                                />
                            </div>
                            {!customValid ? <p className="text-xs text-destructive">Use a colour like #1a2b3c</p> : null}
                        </div>
                    ) : null}
                </div>
            </PopoverContent>
        </Popover>
    );
}
