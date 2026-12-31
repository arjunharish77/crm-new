"use client";

import { StatusBadge } from "@/components/common/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FIELD_OUTCOME_LABELS, type CapturedField, type FieldOutcome } from "@/lib/capture/rules";

const TONE: Record<FieldOutcome, "success" | "warning" | "neutral"> = { NEW: "success", FILLED: "success", CHANGED: "success", KEPT: "neutral", SAME: "neutral", INVALID: "warning", CLEARED: "neutral" };
/** What was passed, and what became of each value. */
export function CapturedFields({ title, fields }: { title: string; fields: CapturedField[] }) {
    if (!fields.length) return null;
    return (
        <div className="space-y-1">
            <h3 className="text-sm font-semibold">{title}</h3>
            <div className="overflow-hidden rounded-lg border">
                <Table>
                    <TableHeader><TableRow><TableHead>Field</TableHead><TableHead>Value</TableHead><TableHead className="w-36">Result</TableHead></TableRow></TableHeader>
                    <TableBody>{fields.map((field) => <TableRow key={field.key}><TableCell className="max-w-40 truncate">{field.label}</TableCell><TableCell className="max-w-56 truncate" title={String(field.value ?? "")}>{Array.isArray(field.value) ? field.value.join(", ") : String(field.value ?? "—")}</TableCell><TableCell><StatusBadge tone={TONE[field.outcome]}>{FIELD_OUTCOME_LABELS[field.outcome]}</StatusBadge></TableCell></TableRow>)}</TableBody>
                </Table>
            </div>
        </div>
    );
}
