"use client";

import type { ReactNode } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { ChoiceOption } from "@/components/targets/choice-list";
import type { TicketPerson } from "@/lib/internal-tickets/types";
import type { TicketSettings } from "@/lib/server/internal-tickets/categories";
import { cn } from "@/lib/utils";
import type { Duration, DurationUnit } from "./category-draft";

/** One of a few choices, each with a line that says what it does. */
export function ChoiceRows<T extends string>({ name, label, value, onChange, options }: { name: string; label: string; value: T; onChange: (value: T) => void; options: Array<{ value: T; label: string; description: string }> }) {
    return (
        <RadioGroup value={value} onValueChange={(next) => onChange(next as T)} aria-label={label} className="@container gap-0 divide-y overflow-hidden rounded-lg border">
            {options.map((option) => (
                <Label key={option.value} htmlFor={`${name}-${option.value}`} className="cursor-pointer items-start gap-2.5 px-3 py-2 font-normal hover:bg-muted/50 has-[[data-state=checked]]:bg-primary/5">
                    <RadioGroupItem id={`${name}-${option.value}`} value={option.value} className="mt-0.5" />
                    <span className="grid min-w-0 flex-1 items-baseline gap-x-3 gap-y-0.5 @lg:grid-cols-[11.5rem_minmax(0,1fr)]">
                        <span className="text-sm font-medium">{option.label}</span>
                        <span className="text-xs text-muted-foreground">{option.description}</span>
                    </span>
                </Label>
            ))}
        </RadioGroup>
    );
}

export function SwitchRow({ id, label, help, checked, onChange }: { id: string; label: string; help?: ReactNode; checked: boolean; onChange: (checked: boolean) => void }) {
    return (
        <div className="flex items-start gap-2.5">
            <Switch id={id} checked={checked} onCheckedChange={onChange} aria-describedby={help ? `${id}-help` : undefined} className="mt-0.5" />
            <div className="min-w-0 space-y-0.5">
                <Label htmlFor={id} className="cursor-pointer">{label}</Label>
                {help ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{help}</p> : null}
            </div>
        </div>
    );
}

const UNITS: DurationUnit[] = ["minutes", "hours", "days"];
export function DurationField({ id, label, value, onChange, help, error, placeholder, className }: { id: string; label: string; value: Duration; onChange: (value: Duration) => void; help?: ReactNode; error?: string | null; placeholder?: string; className?: string }) {
    const describedBy = [error ? `${id}-error` : null, help ? `${id}-help` : null].filter(Boolean).join(" ") || undefined;
    return (
        <div className={cn("space-y-1", className)}>
            <Label htmlFor={id}>{label}</Label>
            <div className="flex gap-1.5">
                <Input id={id} type="number" min={0} step="any" inputMode="decimal" value={value.amount} placeholder={placeholder} aria-invalid={error ? true : undefined} aria-describedby={describedBy} onChange={(event) => onChange({ ...value, amount: event.target.value })} className="w-20" />
                <Select value={value.unit} onValueChange={(unit) => onChange({ ...value, unit: unit as DurationUnit })}>
                    <SelectTrigger aria-label={`${label}: minutes, hours or days`} className="w-28"><SelectValue /></SelectTrigger>
                    <SelectContent>{UNITS.map((unit) => <SelectItem key={unit} value={unit}>{unit}</SelectItem>)}</SelectContent>
                </Select>
            </div>
            {error ? <p id={`${id}-error`} className="text-xs text-destructive">{error}</p> : null}
            {help ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{help}</p> : null}
        </div>
    );
}

export function Notice({ children, tone = "warning" }: { children: ReactNode; tone?: "warning" | "info" }) {
    return <p role="status" className={cn("rounded-lg border px-3 py-2 text-sm", tone === "warning" ? "border-status-warning bg-status-warning/40" : "bg-muted/50 text-muted-foreground")}>{children}</p>;
}
export function ErrorLine({ id, children }: { id?: string; children?: string | null }) {
    return children ? <p id={id} role="alert" className="text-xs text-destructive">{children}</p> : null;
}

/** Says it when someone chosen before was deleted, switched off or lost the module: saving is refused for a deleted person. */
export function UnavailablePeople({ settings, chosenBefore, value }: { settings: Pick<TicketSettings, "people">; chosenBefore: TicketPerson[]; value: string[] }) {
    const names = chosenBefore.filter((person) => value.includes(person.id) && !settings.people.some((one) => one.id === person.id)).map((person) => person.name);
    if (!names.length) return null;
    return <Notice>{names.join(", ")} can&apos;t use tickets now. If they have left, take them out of the list before you save.</Notice>;
}

/** Everyone who can be chosen, and those chosen before who no longer can: they stay in the list so they can be taken out. */
export function peopleOptions(settings: Pick<TicketSettings, "people">, chosenBefore: TicketPerson[]): ChoiceOption[] {
    const known = new Set(settings.people.map((person) => person.id));
    return [
        ...settings.people.map((person) => ({ id: person.id, label: person.away ? `${person.name} (away)` : person.name })),
        ...chosenBefore.filter((person) => !known.has(person.id)).map((person) => ({ id: person.id, label: `${person.name} (can't use tickets now)` })),
    ];
}
