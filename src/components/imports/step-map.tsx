"use client";

import { useId, useMemo, useState } from "react";
import { CheckCircle2, CircleAlert, Save } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { mappedCount, MODULE_NOUN, type ColumnMappings, type ImportFieldOption, type ParsedCsvFile, type WizardModule } from "./import-mapping";

export interface SavedMapping {
    id: string;
    name: string;
    module: string;
}

// The shared pick list can't hold an empty value, so "Don't import" travels as this and is mapped back to "".
const NONE_VALUE = "__none__";
const DONT_IMPORT = "Don’t import";

/** What a field reads as in a column's pick list, and whether another column already uses it. */
export function fieldChoice(field: ImportFieldOption, owner: string | undefined, header: string): { label: string; disabled: boolean } {
    const takenElsewhere = !!owner && owner !== header;
    return { label: `${field.label}${field.required ? " (required)" : ""}${takenElsewhere ? ` (used by “${owner}”)` : ""}`, disabled: takenElsewhere };
}

// One column's pick list. A file can have many columns and a workspace many fields, so the choices
// are only built while this list is open; closed, it is just the button with the chosen field's name.
function ColumnFieldSelect({ id, header, target, chosen, standard, custom, usedBy, onChange }: {
    id: string;
    header: string;
    target: string;
    chosen: ImportFieldOption | undefined;
    standard: ImportFieldOption[];
    custom: ImportFieldOption[];
    usedBy: Map<string, string>;
    onChange: (header: string, target: string) => void;
}) {
    const [open, setOpen] = useState(false);
    const item = (field: ImportFieldOption) => {
        const choice = fieldChoice(field, usedBy.get(field.key), header);
        return <SelectItem key={field.key} value={field.key} disabled={choice.disabled}>{choice.label}</SelectItem>;
    };
    return (
        <Select open={open} onOpenChange={setOpen} value={target || NONE_VALUE} onValueChange={(value) => onChange(header, value === NONE_VALUE ? "" : value)}>
            <SelectTrigger id={id} className="w-full">
                <SelectValue>{chosen ? fieldChoice(chosen, undefined, header).label : DONT_IMPORT}</SelectValue>
            </SelectTrigger>
            <SelectContent position="popper" className="max-h-72">
                {open ? (
                    <>
                        <SelectItem value={NONE_VALUE}>{DONT_IMPORT}</SelectItem>
                        <SelectGroup>
                            <SelectLabel>Standard fields</SelectLabel>
                            {standard.map(item)}
                        </SelectGroup>
                        {custom.length ? (
                            <SelectGroup>
                                <SelectLabel>Custom fields</SelectLabel>
                                {custom.map(item)}
                            </SelectGroup>
                        ) : null}
                    </>
                ) : null}
            </SelectContent>
        </Select>
    );
}

function sampleValues(file: ParsedCsvFile, header: string): string[] {
    const values: string[] = [];
    for (const row of file.rows.slice(0, 50)) {
        const value = (row[header] ?? "").trim();
        if (value && !values.includes(value)) values.push(value);
        if (values.length === 2) break;
    }
    return values;
}

// Step 2: each CSV column → a field (or not imported). Columns were matched automatically by name;
// a field can be used by one column only (it is greyed out for the others). Required fields are
// listed at the top and block the next step until mapped.
export function MapStep({ module, file, fields, mappings, onChange, savedMappings, selectedSavedId, onLoadSaved, onSave, saving }: {
    module: WizardModule;
    file: ParsedCsvFile;
    fields: ImportFieldOption[];
    mappings: ColumnMappings;
    onChange: (header: string, target: string) => void;
    savedMappings: SavedMapping[];
    selectedSavedId: string;
    onLoadSaved: (id: string) => void;
    onSave: (name: string) => void;
    saving: boolean;
}) {
    const loadId = useId();
    const saveId = useId();
    const [name, setName] = useState("");
    const byKey = useMemo(() => new Map(fields.map((field) => [field.key, field])), [fields]);
    const usedBy = useMemo(() => {
        const map = new Map<string, string>();
        for (const [header, target] of Object.entries(mappings)) if (target) map.set(target, header);
        return map;
    }, [mappings]);
    const required = fields.filter((field) => field.required);
    const standard = fields.filter((field) => !field.custom);
    const custom = fields.filter((field) => field.custom);
    const noun = MODULE_NOUN[module];
    const mapped = mappedCount(mappings);

    return (
        <div className="min-w-0 space-y-4">
            <div>
                <h2 className="text-lg font-semibold">Map columns to {noun.one} fields</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                    Columns were matched to fields by their names. Check each one, choose a field, or leave it as “{DONT_IMPORT}”.
                    <span className="tabular-nums"> {mapped} of {file.headers.length} columns will be imported.</span>
                </p>
            </div>

            <div className="grid min-w-0 gap-3 rounded-lg border bg-card p-3 md:grid-cols-2">
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={loadId}>Load a saved mapping</Label>
                    <Select value={selectedSavedId} onValueChange={(value) => value && onLoadSaved(value)} disabled={savedMappings.length === 0}>
                        <SelectTrigger id={loadId} className="w-full">
                            <SelectValue placeholder={savedMappings.length === 0 ? "No saved mappings yet" : "Choose a saved mapping"} />
                        </SelectTrigger>
                        <SelectContent>
                            {savedMappings.map((saved) => <SelectItem key={saved.id} value={saved.id}>{saved.name}</SelectItem>)}
                        </SelectContent>
                    </Select>
                </div>
                <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={saveId}>Save this mapping for next time</Label>
                    <div className="flex min-w-0 gap-2">
                        <Input id={saveId} value={name} maxLength={100} placeholder="Mapping name" onChange={(event) => setName(event.target.value)} className="min-w-0 flex-1" />
                        <Button type="button" variant="outline" disabled={saving || !name.trim() || mapped === 0} onClick={() => onSave(name.trim())}>
                            <Save className="size-4" />
                            {saving ? "Saving…" : "Save"}
                        </Button>
                    </div>
                </div>
            </div>

            {required.length > 0 ? (
                <div data-required-fields className="min-w-0">
                    <h3 className="text-sm font-medium">Required fields</h3>
                    <ul className="mt-2 flex min-w-0 flex-wrap gap-2">
                        {required.map((field) => {
                            const from = usedBy.get(field.key);
                            return (
                                <li key={field.key} data-required={field.key} data-mapped={from ? "yes" : "no"}
                                    className={cn("flex min-w-0 items-center gap-1.5 rounded-md border px-2 py-1 text-sm", from ? "border-status-success" : "border-destructive/40 text-destructive")}>
                                    {from ? <CheckCircle2 className="size-4 shrink-0" aria-hidden /> : <CircleAlert className="size-4 shrink-0" aria-hidden />}
                                    <span className="min-w-0 break-words">{field.label}: {from ? <>from “{from}”</> : "not mapped"}</span>
                                </li>
                            );
                        })}
                    </ul>
                </div>
            ) : null}

            <div className="min-w-0 rounded-lg border">
                <div className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-4 border-b bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground md:grid">
                    <span>Column in your file</span>
                    <span>Import into</span>
                </div>
                <ul className="divide-y">
                    {file.headers.map((header, index) => {
                        const target = mappings[header] ?? "";
                        const field = target ? byKey.get(target) : undefined;
                        const samples = sampleValues(file, header);
                        const selectId = `${loadId}-column-${index}`;
                        return (
                            <li key={header} data-column={header} className="grid min-w-0 gap-2 px-3 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] md:gap-4">
                                <div className="min-w-0">
                                    <label htmlFor={selectId} className="break-words text-sm font-medium">{header}</label>
                                    <p className="truncate text-xs text-muted-foreground" title={samples.join(", ")}>
                                        {samples.length ? <>e.g. {samples.join(", ")}</> : "No values in the first rows"}
                                    </p>
                                </div>
                                <div className="min-w-0 space-y-1">
                                    <ColumnFieldSelect id={selectId} header={header} target={target} chosen={field} standard={standard} custom={custom} usedBy={usedBy} onChange={onChange} />
                                    {field ? (
                                        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                            <Badge variant="outline" data-field-type>{field.type}</Badge>
                                            {field.required ? <Badge variant="outline">Required</Badge> : null}
                                            {field.custom ? <Badge variant="outline">Custom</Badge> : null}
                                            {field.recommended ? <span>Required on forms; rows without it are still imported.</span> : null}
                                            {field.hint ? <span className="min-w-0 break-words">{field.hint}</span> : null}
                                        </div>
                                    ) : null}
                                </div>
                            </li>
                        );
                    })}
                </ul>
            </div>
        </div>
    );
}
