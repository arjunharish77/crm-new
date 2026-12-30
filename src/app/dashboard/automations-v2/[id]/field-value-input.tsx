"use client";

import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formFieldType } from "@/lib/custom-field-types";
import { MultiValueDropdown } from "./builder-shared";

const INPUT_TYPE: Record<string, string> = { NUMBER: "number", DATE: "date", DATETIME: "datetime-local" };
const YES_NO = [{ value: "true", label: "Yes" }, { value: "false", label: "No" }];

/** The new value of a field in a step, in the shape the field asks for. */
export function FieldValueInput({ type, options, value, onChange }: { type?: string; options: Array<{ label: string; value: string }>; value: unknown; onChange: (value: unknown) => void }) {
    const kind = formFieldType(type), choices = kind === "BOOLEAN" ? YES_NO : options;
    if (kind === "MULTI_SELECT") return <MultiValueDropdown options={options} value={value} onChange={onChange} placeholder="New value" className="w-full" />;
    if (choices.length) {
        return (
            <Select value={value === undefined || value === null ? "" : String(value)} onValueChange={onChange}>
                <SelectTrigger aria-label="New value"><SelectValue placeholder="New value" /></SelectTrigger>
                <SelectContent>{choices.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
            </Select>
        );
    }
    return <Input aria-label="New value" type={INPUT_TYPE[kind] ?? "text"} value={value === undefined || value === null ? "" : String(value)} placeholder="New value" onChange={(event) => onChange(event.target.value)} />;
}
