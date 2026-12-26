"use client";

import { useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { fieldRuleKind, FIELD_RULE_MESSAGE_MAX_LENGTH, type FieldRules } from "@/lib/field-rules";

// The two extra tabs of the field window (Settings › Data › Fields; MH-18, 25 Dec 2026): the rules
// a value must keep, and the dropdown this field's choices depend on. What they hold is checked
// and stored by the server (lib/server/field-rules.ts); the checks themselves are in lib/field-rules.ts.

export type RulesDraft = { minLength: string; maxLength: string; format: string; pattern: string; min: string; max: string; date: string; message: string };

const text = (value: unknown) => (value === undefined || value === null ? "" : String(value));

export function rulesDraftOf(rules: FieldRules | null | undefined): RulesDraft {
    return {
        minLength: text(rules?.minLength), maxLength: text(rules?.maxLength), format: text(rules?.format), pattern: text(rules?.pattern),
        min: text(rules?.min), max: text(rules?.max), date: text(rules?.date), message: text(rules?.message),
    };
}

const ANY = "ANY";
const FORMATS = [
    { value: ANY, label: "Anything" },
    { value: "LETTERS", label: "Letters and spaces only" },
    { value: "DIGITS", label: "Digits only" },
    { value: "EMAIL", label: "An email address" },
    { value: "PATTERN", label: "A pattern of your own" },
];
const DATE_RULES = [
    { value: ANY, label: "Any date" },
    { value: "NOT_PAST", label: "Today or later (not in the past)" },
    { value: "NOT_FUTURE", label: "Today or earlier (not in the future)" },
];

function NumberBox({ id, label, value, onChange, unit, whole }: { id: string; label: string; value: string; onChange: (value: string) => void; unit?: string; whole?: boolean }) {
    return (
        <div className="space-y-1">
            <Label htmlFor={id}>{label}</Label>
            <div className="flex items-center gap-2">
                <Input id={id} type="number" inputMode={whole ? "numeric" : "decimal"} min={whole ? 1 : undefined} step={whole ? 1 : "any"} value={value} onChange={(event) => onChange(event.target.value)} className="w-28" />
                {unit ? <span className="text-sm text-muted-foreground">{unit}</span> : null}
            </div>
        </div>
    );
}

export function RulesPanel({ type, label, draft, onChange, error }: {
    type: string;
    label: string;
    draft: RulesDraft;
    onChange: (next: RulesDraft) => void;
    error?: string;
}) {
    const kind = fieldRuleKind(type);
    const set = (patch: Partial<RulesDraft>) => onChange({ ...draft, ...patch });
    const name = label.trim() || "This field";
    const example = kind === "text" ? `${name} must be at least 4 characters.` : kind === "number" ? `${name} must be 100 or less.` : `${name} can't be in the past.`;
    if (!kind) return <p className="text-sm text-muted-foreground">Rules are for text, number and date fields.</p>;
    return (
        <div className="space-y-3">
            <p className="text-sm text-muted-foreground">A value that breaks a rule is refused on forms, in imports and from the API. Values already saved stay as they are until someone edits them.</p>
            {kind === "text" ? (
                <>
                    <div className="flex flex-wrap items-end gap-4">
                        <NumberBox id="rule-min-length" label="Shortest length" value={draft.minLength} onChange={(minLength) => set({ minLength })} unit="characters" whole />
                        <NumberBox id="rule-max-length" label="Longest length" value={draft.maxLength} onChange={(maxLength) => set({ maxLength })} unit="characters" whole />
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor="rule-format">Format</Label>
                        <Select value={draft.format || ANY} onValueChange={(format) => set({ format: format === ANY ? "" : format })}>
                            <SelectTrigger id="rule-format" className="w-64"><SelectValue /></SelectTrigger>
                            <SelectContent>{FORMATS.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
                        </Select>
                    </div>
                    {draft.format === "PATTERN" ? (
                        <div className="space-y-1">
                            <Label htmlFor="rule-pattern">Pattern</Label>
                            <Input id="rule-pattern" value={draft.pattern} onChange={(event) => set({ pattern: event.target.value })} className="font-mono" placeholder="[A-Z]{5}[0-9]{4}[A-Z]" aria-describedby="rule-pattern-help" />
                            <p id="rule-pattern-help" className="text-xs text-muted-foreground">A regular expression the whole value must match. The example allows five capital letters, four digits and one capital letter.</p>
                        </div>
                    ) : null}
                </>
            ) : kind === "number" ? (
                <div className="flex flex-wrap items-end gap-4">
                    <NumberBox id="rule-min" label="Smallest value" value={draft.min} onChange={(min) => set({ min })} />
                    <NumberBox id="rule-max" label="Largest value" value={draft.max} onChange={(max) => set({ max })} />
                </div>
            ) : (
                <div className="space-y-1">
                    <Label htmlFor="rule-date">Allowed dates</Label>
                    <Select value={draft.date || ANY} onValueChange={(date) => set({ date: date === ANY ? "" : date })}>
                        <SelectTrigger id="rule-date" className="w-72"><SelectValue /></SelectTrigger>
                        <SelectContent>{DATE_RULES.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
                    </Select>
                </div>
            )}
            <div className="space-y-1">
                <Label htmlFor="rule-message">Message when a value is refused</Label>
                <Input id="rule-message" value={draft.message} maxLength={FIELD_RULE_MESSAGE_MAX_LENGTH} onChange={(event) => set({ message: event.target.value })} aria-describedby="rule-message-help" />
                <p id="rule-message-help" className="text-xs text-muted-foreground">Leave empty for a plain message, like “{example}”</p>
            </div>
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        </div>
    );
}

export type ParentChoice = { id: string; label: string; options: string[] };

const NONE = "NONE";

export function DependsOnPanel({ label, options, parents, parentId, onParentChange, optionParents, onOptionParentsChange, error }: {
    label: string;
    /** This field's options, as typed on the Field tab. */
    options: string[];
    /** The dropdowns this field may depend on. */
    parents: ParentChoice[];
    parentId: string;
    onParentChange: (parentId: string) => void;
    /** Option of this field -> the parent values it is offered for. */
    optionParents: Record<string, string[]>;
    onOptionParentsChange: (next: Record<string, string[]>) => void;
    error?: string;
}) {
    const parent = parents.find((item) => item.id === parentId) ?? null;
    const name = label.trim() || "this field";
    // Values options are still tied to although the parent no longer has them.
    const gone = parent ? [...new Set(options.flatMap((option) => optionParents[option] ?? []))].filter((value) => !parent.options.includes(value)) : [];
    const values = parent ? [...parent.options, ...gone] : [];
    const [chosen, setChosen] = useState("");
    const current = values.includes(chosen) ? chosen : values[0] ?? "";
    const tied = options.filter((option) => (optionParents[option] ?? []).length > 0).length;

    const toggle = (option: string, on: boolean) => {
        const before = optionParents[option] ?? [];
        const after = on ? [...new Set([...before, current])] : before.filter((value) => value !== current);
        const next = { ...optionParents };
        if (after.length) next[option] = after;
        else delete next[option];
        onOptionParentsChange(next);
    };

    return (
        <div className="space-y-3">
            <div className="space-y-1">
                <Label htmlFor="depends-on-parent">Choices depend on</Label>
                <Select value={parent ? parent.id : NONE} onValueChange={(value) => onParentChange(value === NONE ? "" : value)}>
                    <SelectTrigger id="depends-on-parent" className="w-72"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value={NONE}>Nothing: every option is always offered</SelectItem>
                        {parents.map((item) => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}
                    </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                    {parents.length
                        ? "Another dropdown of the same record. For example, Course can depend on University, so a form offers only that university's courses."
                        : "There is no other dropdown field to depend on yet. Add one first (for example University), then come back here."}
                </p>
            </div>
            {parent && options.length === 0 ? <p className="text-sm text-muted-foreground">Add the options of this field on the Field tab first.</p> : null}
            {parent && options.length > 0 && values.length === 0 ? <p className="text-sm text-muted-foreground">“{parent.label}” has no options yet. Add them to that field first.</p> : null}
            {parent && options.length > 0 && values.length > 0 ? (
                <>
                    <div className="space-y-1">
                        <Label htmlFor="depends-on-value">When {parent.label} is</Label>
                        <Select value={current} onValueChange={setChosen}>
                            <SelectTrigger id="depends-on-value" className="w-72"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                {values.map((value) => <SelectItem key={value} value={value}>{value}{gone.includes(value) ? " (no longer an option)" : ""}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="space-y-1">
                        <div className="flex items-baseline justify-between gap-2">
                            <span id="depends-on-options-label" className="text-sm font-medium">Offer these options of {name}</span>
                            <span className="shrink-0 text-xs text-muted-foreground">{tied} of {options.length} depend on a value</span>
                        </div>
                        <div role="group" aria-labelledby="depends-on-options-label" className="max-h-52 space-y-1.5 overflow-y-auto rounded-md border bg-card p-2.5">
                            {options.map((option) => {
                                const own = optionParents[option] ?? [];
                                const others = own.filter((value) => value !== current);
                                const note = own.length === 0 ? "always offered" : others.length ? `also for ${others.join(", ")}` : "";
                                return (
                                    <label key={option} className="flex min-w-0 items-center gap-2 text-sm">
                                        <Checkbox checked={own.includes(current)} onCheckedChange={(checked) => toggle(option, checked === true)} />
                                        <span className="min-w-0 truncate">{option}</span>
                                        {note ? <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={note}>{note}</span> : null}
                                    </label>
                                );
                            })}
                        </div>
                        <p className="text-xs text-muted-foreground">Tick the options that belong to “{current}”, then pick the next value. An option ticked for no value is always offered.</p>
                    </div>
                    {gone.length ? (
                        <p className="text-xs text-status-warning-foreground">
                            {gone.map((value) => `“${value}”`).join(", ")} {gone.length === 1 ? "is" : "are"} no longer an option of {parent.label}. Options ticked only for {gone.length === 1 ? "it" : "them"} are offered only on records that still hold that value: tick them for another value, or untick them.
                        </p>
                    ) : null}
                </>
            ) : null}
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        </div>
    );
}
