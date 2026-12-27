"use client";

import { Plus, Trash2 } from "lucide-react";
import { ChoiceList } from "@/components/targets/choice-list";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { DesignCondition, DesignOperator } from "@/lib/designed-report";
import { RELATIVE_DATE_TOKENS } from "@/lib/query-filters";
import type { TargetField } from "@/lib/server/targets/choices";

// The conditions of a custom target: every one must be met. "is" takes several choices, any of which will do.

const WORDS: Record<DesignOperator, string> = {
    is: "is", is_not: "is not", contains: "contains", is_empty: "is empty", is_not_empty: "has a value", more_than: "is more than", less_than: "is less than", at_least: "is at least", at_most: "is at most",
    before: "is before", after: "is after", on: "is on", in_period: "is in", in_last_days: "is in the last … days", not_in_last_days: "isn't in the last … days", older_than_days: "is older than … days", in_next_days: "is in the next … days",
};
const DAYS: DesignOperator[] = ["in_last_days", "not_in_last_days", "older_than_days", "in_next_days"];
const NOTHING: DesignOperator[] = ["is_empty", "is_not_empty"];

/** Whether a condition says enough to be used. */
export const isComplete = (condition: DesignCondition) => Boolean(condition.field) && (NOTHING.includes(condition.operator) || (Array.isArray(condition.value) ? condition.value.length > 0 : condition.value !== undefined && condition.value !== ""));

export function ConditionsEditor({ fields, value, onChange }: { fields: TargetField[]; value: DesignCondition[]; onChange: (value: DesignCondition[]) => void }) {
    const offered = fields.filter((field) => field.operators.length);
    const change = (index: number, next: DesignCondition) => onChange(value.map((item, at) => (at === index ? next : item)));
    const first = (key: string): DesignCondition => ({ field: key, operator: offered.find((field) => field.key === key)?.operators[0] ?? "is" });
    return (
        <div className="space-y-2">
            {value.map((condition, index) => {
                const field = offered.find((item) => item.key === condition.field);
                const name = `Condition ${index + 1}`;
                return (
                    <div key={index} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[minmax(0,1.1fr)_minmax(0,.9fr)_minmax(0,1.2fr)_auto]">
                        <Select value={condition.field} onValueChange={(key) => change(index, first(key))}>
                            <SelectTrigger className="w-full max-sm:col-start-1" aria-label={`${name}: field`}><SelectValue placeholder="Field" /></SelectTrigger>
                            <SelectContent>
                                {offered.map((item) => <SelectItem key={item.key} value={item.key}>{item.label}</SelectItem>)}
                                {condition.field && !field ? <SelectItem value={condition.field} disabled>A deleted field</SelectItem> : null}
                            </SelectContent>
                        </Select>
                        <Select value={condition.operator} onValueChange={(operator) => change(index, { field: condition.field, operator: operator as DesignOperator })}>
                            <SelectTrigger className="w-full max-sm:col-start-1" aria-label={`${name}: comparison`}><SelectValue /></SelectTrigger>
                            <SelectContent>{(field?.operators ?? [condition.operator]).map((operator) => <SelectItem key={operator} value={operator}>{WORDS[operator]}</SelectItem>)}</SelectContent>
                        </Select>
                        <div className="min-w-0 max-sm:col-start-1">{field ? <ValueBox field={field} condition={condition} name={name} onChange={(next) => change(index, next)} /> : null}</div>
                        <IconButton label={`Remove condition ${index + 1}`} className="max-sm:col-start-2 max-sm:row-start-1" onClick={() => onChange(value.filter((_, at) => at !== index))}><Trash2 className="size-4" /></IconButton>
                    </div>
                );
            })}
            {value.length < 12 ? <Button type="button" size="sm" variant="outline" disabled={!offered.length} onClick={() => onChange([...value, first(offered[0].key)])}><Plus className="size-4" />Add condition</Button> : null}
        </div>
    );
}

function ValueBox({ field, condition, name, onChange }: { field: TargetField; condition: DesignCondition; name: string; onChange: (condition: DesignCondition) => void }) {
    const { operator, value } = condition;
    const set = (next: DesignCondition["value"]) => onChange({ field: condition.field, operator, ...(next === undefined ? {} : { value: next }) });
    const label = `${name}: value`;
    if (NOTHING.includes(operator)) return null;
    if (field.type === "yesno") {
        return <Select value={typeof value === "boolean" ? String(value) : ""} onValueChange={(next) => set(next === "true")}><SelectTrigger className="w-full" aria-label={label}><SelectValue placeholder="Yes or no" /></SelectTrigger><SelectContent><SelectItem value="true">Yes</SelectItem><SelectItem value="false">No</SelectItem></SelectContent></Select>;
    }
    if (operator === "in_period") {
        return <Select value={typeof value === "string" ? value : ""} onValueChange={set}><SelectTrigger className="w-full" aria-label={label}><SelectValue placeholder="Choose" /></SelectTrigger><SelectContent>{RELATIVE_DATE_TOKENS.map((token) => <SelectItem key={token.value} value={token.value}>{token.label}</SelectItem>)}</SelectContent></Select>;
    }
    if (field.options && (operator === "is" || operator === "is_not")) return <ChoiceList options={field.options} label={label} placeholder="Choose" value={(Array.isArray(value) ? value : value === undefined ? [] : [value]).map(String)} onChange={(next) => set(next.length ? next : undefined)} />;
    if (field.type === "date" && !DAYS.includes(operator)) return <Input type="date" aria-label={label} value={typeof value === "string" ? value : ""} onChange={(event) => set(event.target.value || undefined)} />;
    if (DAYS.includes(operator) || ["number", "money", "days", "minutes"].includes(field.type)) {
        return <Input type="number" inputMode="decimal" min={DAYS.includes(operator) ? 0 : undefined} step={DAYS.includes(operator) ? 1 : "any"} aria-label={label} value={typeof value === "number" ? value : ""} onChange={(event) => set(event.target.value === "" || !Number.isFinite(Number(event.target.value)) ? undefined : Number(event.target.value))} />;
    }
    return <Input aria-label={label} maxLength={200} value={typeof value === "string" ? value : ""} onChange={(event) => set(event.target.value || undefined)} />;
}
