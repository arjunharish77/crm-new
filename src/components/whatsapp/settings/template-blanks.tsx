"use client";

import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TemplatePreview } from "@/components/whatsapp/chat-composer";
import { apiFetch } from "@/lib/api";
import type { StepVariable } from "@/lib/whatsapp/automation-step";
import type { TemplateComponent, TemplateField } from "@/lib/whatsapp/templates";

const STANDARD = [
    { source: "lead.name", label: "Lead's name" }, { source: "lead.firstName", label: "Lead's first name" }, { source: "lead.email", label: "Lead's email" }, { source: "lead.phone", label: "Lead's phone" },
    { source: "lead.company", label: "Lead's company" }, { source: "lead.source", label: "Lead's source" }, { source: "lead.status", label: "Lead's status" },
    { source: "owner.name", label: "Owner's name" }, { source: "owner.firstName", label: "Owner's first name" },
];
const ASK = "ask";

/** What fills each blank of a template, with the result below. `ask` is the choice for leaving a blank to the person sending. */
export function TemplateBlanks({ template, variables, onChange, ask, examples, onExamplesChange, hidePreview }: {
    template: { components: TemplateComponent[]; fields: TemplateField[] }; variables: Record<string, StepVariable>; onChange: (variables: Record<string, StepVariable>) => void; ask?: string;
    /** In the template builder: an example for each blank, which Meta reviews the template with. */
    examples?: Record<string, string>; onExamplesChange?: (examples: Record<string, string>) => void; hidePreview?: boolean;
}) {
    const [custom, setCustom] = useState<Array<{ source: string; label: string }> | null>(null);
    useEffect(() => {
        let stale = false;
        apiFetch<Array<{ key: string; label?: string; name?: string }>>("/custom-fields?objectType=LEAD").then((fields) => {
            if (!stale && Array.isArray(fields)) setCustom(fields.filter((field) => /^[A-Za-z0-9_]{1,100}$/.test(field.key)).map((field) => ({ source: `lead.${field.key}`, label: field.label || field.name || field.key })));
        }, () => undefined);
        return () => { stale = true; };
    }, []);
    const labels = new Map([...STANDARD, ...(custom ?? [])].map((item) => [item.source, item.label]));
    const choose = (key: string, source: string) => {
        const next = { ...variables };
        if (source === ASK) delete next[key]; else next[key] = source === "text" ? { source, value: "" } : { source };
        onChange(next);
    };
    const name = (source: string) => labels.get(source) ?? (custom ? "Removed field" : source.slice(source.indexOf(".") + 1));
    const sample = Object.fromEntries(Object.entries(variables).map(([key, variable]) => [key, variable.source === "text" ? variable.value ?? "" : `[${name(variable.source)}]`]));
    return (
        <div className="space-y-4">
            {template.fields.map((field) => {
                const variable = variables[field.key];
                const unknown = variable && variable.source !== "text" && !labels.has(variable.source);
                return (
                    <div key={field.key} className="space-y-1.5">
                        <Label htmlFor={`blank-${field.key}`}>{field.label.charAt(0).toUpperCase() + field.label.slice(1)}</Label>
                        <div className={onExamplesChange ? "grid items-start gap-2 sm:grid-cols-2" : "space-y-1.5"}>
                        <Select value={variable?.source ?? (ask ? ASK : "")} onValueChange={(source) => choose(field.key, source)}>
                            <SelectTrigger id={`blank-${field.key}`} className="w-full"><SelectValue placeholder="Choose what fills it" /></SelectTrigger>
                            <SelectContent>
                                {ask ? <SelectItem value={ASK}>{ask}</SelectItem> : null}
                                <SelectItem value="text">The same text every time</SelectItem>
                                <SelectGroup><SelectLabel>Lead and owner</SelectLabel>{STANDARD.map((item) => <SelectItem key={item.source} value={item.source}>{item.label}</SelectItem>)}</SelectGroup>
                                {custom?.length || unknown ? <SelectGroup><SelectLabel>Custom fields</SelectLabel>{(custom ?? []).map((item) => <SelectItem key={item.source} value={item.source}>{item.label}</SelectItem>)}{unknown ? <SelectItem value={variable.source}>{name(variable.source)}</SelectItem> : null}</SelectGroup> : null}
                            </SelectContent>
                        </Select>
                        {variable?.source === "text" ? <Input aria-label={`Text for ${field.label}`} value={variable.value ?? ""} maxLength={1024} onChange={(event) => onChange({ ...variables, [field.key]: { source: "text", value: event.target.value } })} /> : null}
                        {onExamplesChange ? <Input aria-label={`Example for ${field.label}`} placeholder="An example, such as Asha" value={examples?.[field.key] ?? ""} maxLength={200} onChange={(event) => onExamplesChange({ ...examples, [field.key]: event.target.value })} /> : null}
                        </div>
                    </div>
                );
            })}
            {hidePreview ? null : <TemplatePreview template={template} values={sample} />}
        </div>
    );
}
