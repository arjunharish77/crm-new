"use client";

import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { PortalResults } from "@/lib/portals/results";

export type ResultsChoice = Partial<Record<"portalId" | "form" | "programme" | "came", string>>;
const ALL = "__all";

/** Which portal, form, programme and way people came. A choice shows only where there is something to choose. */
export function ResultsFilters({ report, value, onChange, withPortal = false }: { report: PortalResults | null; value: ResultsChoice; onChange: (next: ResultsChoice) => void; withPortal?: boolean }) {
    if (!report?.portals) return null;
    const set = (key: keyof ResultsChoice, chosen: string) => {
        // Another portal has other forms, programmes and partners.
        const { [key]: _old, ...rest } = key === "portalId" ? {} as ResultsChoice : value;
        onChange(chosen === ALL ? rest : { ...rest, [key]: chosen });
    };
    const choice = (key: keyof ResultsChoice, label: string, every: string | null, options: Array<{ value: string; label: string }>, chosen: string) => (
        <div className="grid min-w-0 gap-1">
            <Label htmlFor={`results-${key}`} className="text-xs text-muted-foreground">{label}</Label>
            <Select value={chosen} onValueChange={(next) => set(key, next)}>
                <SelectTrigger id={`results-${key}`} className="h-8 w-[200px] max-w-full"><SelectValue /></SelectTrigger>
                <SelectContent>{every ? <SelectItem value={ALL}>{every}</SelectItem> : null}{options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
            </Select>
        </div>
    );
    const named = (rows: Array<{ id: string; name: string }>) => rows.map((row) => ({ value: row.id, label: row.name }));
    return (
        <>
            {withPortal && report.portals.length > 1 ? choice("portalId", "Portal", null, named(report.portals), value.portalId ?? report.portal?.id ?? "") : null}
            {report.forms.length > 1 || value.form ? choice("form", "Form", "All forms", named(report.forms), value.form ?? ALL) : null}
            {report.programmes.length > 1 || value.programme ? choice("programme", "Programme", "All programmes", named(report.programmes), value.programme ?? ALL) : null}
            {report.ways.length || value.came ? choice("came", "How they came", "Everybody", report.ways, value.came ?? ALL) : null}
        </>
    );
}
