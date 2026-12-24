"use client";

import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { OBJECT_LABELS, formatFieldLabel } from "@/lib/report-fields";
import { operatorNeedsValue, reportFieldType, reportOperators, reportValueOptions, startReportFilter, withSavedValue, type ReportLists, type ValueOption } from "@/lib/report-value-options";

export type ReportFilterRow = { object: string; field: string; operator: string; value?: string | number | boolean | null };

export function PlainSelect({ label, value, options, onChange, placeholder }: { label: string; value: string; options: ValueOption[]; onChange: (value: string) => void; placeholder?: string }) {
    return (
        <Select value={value} onValueChange={onChange}>
            <SelectTrigger aria-label={label} className="w-full min-w-0"><SelectValue placeholder={placeholder} /></SelectTrigger>
            <SelectContent>
                {options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
            </SelectContent>
        </Select>
    );
}

/** Field names for a pick list, keeping a saved field the list leaves out. */
export function fieldOptions(fields: string[], current?: string): ValueOption[] {
    const all = current && !fields.includes(current) ? [...fields, current] : fields;
    return all.map((field) => ({ value: field, label: formatFieldLabel(field) }));
}

export const objectOptions = (objects: string[]): ValueOption[] => objects.map((object) => ({ value: object, label: OBJECT_LABELS[object] ?? formatFieldLabel(object) }));

// The filter rows of the report builder and of a metric: record, field, comparison and value.
export function ReportFilterRows({ filters, onChange, objects, fieldsFor, defaultField, lists, emptyText }: {
    filters: ReportFilterRow[];
    onChange: (filters: ReportFilterRow[]) => void;
    objects: string[];
    fieldsFor: (object: string) => string[];
    defaultField: (object: string) => string;
    lists: ReportLists;
    emptyText: string;
}) {
    const replace = (index: number, next: ReportFilterRow) => onChange(filters.map((filter, at) => (at === index ? next : filter)));
    const start = (object: string, field: string) => startReportFilter(object, field, lists);
    return (
        <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">Filters</h3>
                <Button type="button" variant="outline" size="sm" disabled={!objects.length} onClick={() => onChange([...filters, start(objects[0], defaultField(objects[0]))])}><Plus className="size-4" />Add filter</Button>
            </div>
            {filters.length === 0 ? <p className="text-sm text-muted-foreground">{emptyText}</p> : (
                <ul className="space-y-2">
                    {filters.map((filter, index) => {
                        const options = reportValueOptions(filter.object, filter.field, lists);
                        const type = reportFieldType(filter.field);
                        const name = `Filter ${index + 1}`;
                        const text = String(filter.value ?? "");
                        return (
                            <li key={index} className="grid gap-2 rounded-lg border p-2 @min-[480px]/reports:grid-cols-2 @min-[1000px]/reports:grid-cols-[repeat(4,minmax(0,1fr))_auto]">
                                <PlainSelect label={`${name}: record`} value={filter.object} options={objectOptions(objects)} onChange={(object) => replace(index, start(object, defaultField(object)))} />
                                <PlainSelect label={`${name}: field`} value={filter.field} options={fieldOptions(fieldsFor(filter.object), filter.field)} onChange={(field) => replace(index, start(filter.object, field))} />
                                <PlainSelect label={`${name}: comparison`} value={filter.operator} options={reportOperators(filter.field, options.length > 0, filter.operator)} onChange={(operator) => replace(index, { ...filter, operator })} />
                                {!operatorNeedsValue(filter.operator) ? <span className="hidden @min-[1000px]/reports:block" />
                                    : options.length > 0 && filter.operator !== "contains" ? <PlainSelect label={`${name}: value`} value={text} placeholder="Choose a value" options={withSavedValue(options, filter.value)} onChange={(value) => replace(index, { ...filter, value })} />
                                        : <Input aria-label={`${name}: value`} type={type === "date" ? "date" : type === "text" || type === "code" ? "text" : "number"} value={type === "date" ? text.slice(0, 10) : text} placeholder="Value" onChange={(event) => replace(index, { ...filter, value: event.target.value })} />}
                                <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove filter ${index + 1}`} onClick={() => onChange(filters.filter((_, at) => at !== index))}><Trash2 className="size-4" /></Button>
                            </li>
                        );
                    })}
                </ul>
            )}
        </div>
    );
}
