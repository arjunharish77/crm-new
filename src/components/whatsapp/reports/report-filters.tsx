"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { isWhatsAppReportKey, SOURCE_KEYS, SOURCES, WHATSAPP_REPORTS, type LogOption, type LogOptions, type WhatsAppFilterName } from "@/lib/whatsapp/reports";

// The WhatsApp reports' own filters, beside the report page's dates, person and team (owner decision W17):
// our number, the account, a template and where the message came from. Each report takes the ones that
// mean something for it (WHATSAPP_REPORTS).

export type WhatsAppReportChoice = Partial<Record<WhatsAppFilterName, string>>;

/** Query parameters for a WhatsApp report (empty for any other report). */
export function whatsAppReportParams(reportKey: string, choice: WhatsAppReportChoice): Record<string, string> {
    if (!isWhatsAppReportKey(reportKey)) return {};
    const offered: readonly WhatsAppFilterName[] = WHATSAPP_REPORTS[reportKey].filters;
    return Object.fromEntries(offered.flatMap((name) => (choice[name] ? [[name, choice[name]!]] : [])));
}

const ALL = "__all";
const SOURCE_OPTIONS: LogOption[] = SOURCE_KEYS.map((key) => ({ id: key, name: SOURCES[key] }));

export function WhatsAppReportFilters({ reportKey, value, onChange }: { reportKey: string; value: WhatsAppReportChoice; onChange: (value: WhatsAppReportChoice) => void }) {
    const on = isWhatsAppReportKey(reportKey);
    const [options, setOptions] = useState<LogOptions | null>(null);
    useEffect(() => {
        if (!on) return;
        let live = true;
        // Without the lists the report still works; only these filters are left out.
        apiFetch<LogOptions>("/communications/whatsapp/log/options").then((data) => { if (live) setOptions(data); }).catch(() => undefined);
        return () => { live = false; };
    }, [on]);
    if (!on || !options) return null;
    const offered: readonly WhatsAppFilterName[] = WHATSAPP_REPORTS[reportKey].filters;
    const set = (name: WhatsAppFilterName, next: string) => onChange({ ...value, [name]: next });
    const filters: Array<{ name: WhatsAppFilterName; label: string; all: string; options: LogOption[] }> = [
        // One number or one account needs no choice.
        ...(options.numbers.length > 1 ? [{ name: "number" as const, label: "Our number", all: "All our numbers", options: options.numbers }] : []),
        ...(options.accounts.length > 1 ? [{ name: "account" as const, label: "Account", all: "All accounts", options: options.accounts }] : []),
        ...(options.templates.length ? [{ name: "template" as const, label: "Template", all: "All messages", options: options.templates }] : []),
        { name: "source" as const, label: "Source", all: "All sources", options: SOURCE_OPTIONS },
    ].filter((filter) => offered.includes(filter.name));
    return (
        <>
            {filters.map((filter) => {
                const chosen = value[filter.name] ?? "";
                const shown = chosen && !filter.options.some((option) => option.id === chosen) ? [{ id: chosen, name: "No longer in the list" }, ...filter.options] : filter.options;
                return (
                    <div key={filter.name} className="grid min-w-0 gap-1">
                        <Label htmlFor={`whatsapp-report-${filter.name}`} className="text-xs text-muted-foreground">{filter.label}</Label>
                        <Select value={chosen || ALL} onValueChange={(next) => set(filter.name, next === ALL ? "" : next)}>
                            <SelectTrigger id={`whatsapp-report-${filter.name}`} className="h-8 w-full sm:w-[190px]"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value={ALL}>{filter.all}</SelectItem>
                                {shown.map((option) => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                );
            })}
        </>
    );
}
