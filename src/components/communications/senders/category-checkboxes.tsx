"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { SENDER_CATEGORIES, SENDER_CATEGORY_LABELS, type SenderCategory } from "@/lib/communication-senders/constants";

export function CategoryCheckboxes({ idPrefix, value, onChange, disabled }: { idPrefix: string; value: SenderCategory[]; onChange: (next: SenderCategory[]) => void; disabled?: boolean }) {
    return (
        <fieldset className="min-w-0 space-y-2" disabled={disabled}>
            <legend className="text-sm font-medium">Kinds of message</legend>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
                {SENDER_CATEGORIES.map((category) => (
                    <div key={category} className="flex items-center gap-2">
                        <Checkbox
                            id={`${idPrefix}-${category}`}
                            checked={value.includes(category)}
                            onCheckedChange={(checked) => onChange(checked ? SENDER_CATEGORIES.filter((c) => c === category || value.includes(c)) : value.filter((c) => c !== category))}
                        />
                        <Label htmlFor={`${idPrefix}-${category}`} className="font-normal">{SENDER_CATEGORY_LABELS[category]}</Label>
                    </div>
                ))}
            </div>
        </fieldset>
    );
}
