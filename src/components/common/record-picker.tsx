"use client";

import React from "react";
import { withArticle } from "@/lib/display/article";
import { Check, ChevronsUpDown, Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { StandardDialog } from "@/components/common/standard-dialog";
import { getRecentRecords } from "@/lib/recent-records";

export type PickableEntity = "lead" | "opportunity" | "application" | "user";
export type PickedRecord = { id: string; label: string; detail?: string };

// A searchable picker for a lead, opportunity or user (UI/UX plan Phase 1, RecordPicker). It
// replaces plain selects that loaded only the first 100 records, and text prompts that asked
// for a raw id. Leads and opportunities are searched on the server, under the same record
// access as their lists; users are the tenant's user list, filtered as you type.

const PAGE = 20;
const LIST_PATH = { lead: "/leads", opportunity: "/opportunities", application: "/applications" } as const;

export function toRecord(entity: PickableEntity, item: any): PickedRecord {
    if (entity === "user") return { id: item.id, label: item.name || item.email || "User", detail: item.name ? item.email : undefined };
    if (entity === "opportunity") return { id: item.id, label: item.title || "Opportunity", detail: item.lead?.name || undefined };
    if (entity === "application") return { id: item.id, label: item.applicationNumber || "Application", detail: [item.applicantName, item.programName].filter(Boolean).join(" · ") || undefined };
    return { id: item.id, label: item.name || item.email || item.company || "Lead", detail: [item.email || item.phone, item.company].filter(Boolean).join(" · ") || undefined };
}

export function listOf(response: any): any[] {
    return Array.isArray(response) ? response : Array.isArray(response?.data) ? response.data : [];
}

// The search box of the lead and opportunity lists: leads by name, email, company or phone number,
// opportunities by title or lead. The server leaves out fields hidden from the person.
export function searchParamsFor(term: string, pageSize = PAGE): URLSearchParams {
    const params = new URLSearchParams({ page: "1", limit: String(pageSize) });
    if (term) params.set("q", term);
    return params;
}

async function search(entity: PickableEntity, term: string, signal: AbortSignal, activeOnly = false): Promise<PickedRecord[]> {
    if (entity === "user") {
        const users = listOf(await apiFetch("/users", { signal }));
        const needle = term.toLowerCase();
        return users
            .filter((user) => !activeOnly || (user.status ?? "ACTIVE") === "ACTIVE")
            .filter((user) => !needle || `${user.name ?? ""} ${user.email ?? ""}`.toLowerCase().includes(needle))
            .slice(0, 50)
            .map((user) => toRecord(entity, user));
    }
    const params = entity === "application" ? new URLSearchParams({ page: "1", limit: String(PAGE), search: term }) : searchParamsFor(term);
    const path = LIST_PATH[entity];
    return listOf(await apiFetch(`${path}?${params.toString()}`, { signal })).map((item) => toRecord(entity, item));
}

async function fetchOne(entity: PickableEntity, id: string): Promise<PickedRecord | null> {
    try {
        if (entity === "user") return (await search("user", "", new AbortController().signal)).find((user) => user.id === id) ?? null;
        const item = await apiFetch(`${LIST_PATH[entity]}/${id}`);
        return item ? toRecord(entity, item) : null;
    } catch {
        return null;
    }
}

export function RecordPicker({
    entity,
    value,
    onChange,
    id,
    placeholder,
    disabled,
    allowClear = true,
    invalid,
    describedBy,
    className,
    keepSelection = true,
    activeOnly,
}: {
    entity: PickableEntity;
    value: string | null | undefined;
    onChange: (id: string | null, record: PickedRecord | null) => void;
    id?: string;
    placeholder?: string;
    disabled?: boolean;
    allowClear?: boolean;
    invalid?: boolean;
    describedBy?: string;
    className?: string;
    // false: act as an "add" control that reports each pick and goes back to its placeholder.
    keepSelection?: boolean;
    // Users only: leave out people whose account is switched off.
    activeOnly?: boolean;
}) {
    const [open, setOpen] = React.useState(false);
    const [term, setTerm] = React.useState("");
    const [results, setResults] = React.useState<PickedRecord[]>([]);
    const [loading, setLoading] = React.useState(false);
    const [failed, setFailed] = React.useState(false);
    const [selected, setSelected] = React.useState<PickedRecord | null>(null);

    // Label for an id that came from outside (initial value, or set by the parent).
    React.useEffect(() => {
        if (!value) { setSelected(null); return; }
        if (selected?.id === value) return;
        let cancelled = false;
        fetchOne(entity, value).then((record) => { if (!cancelled) setSelected(record ?? { id: value, label: "Selected record" }); });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [entity, value]);

    React.useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        setLoading(true);
        setFailed(false);
        const timer = window.setTimeout(() => {
            search(entity, term.trim(), controller.signal, activeOnly)
                .then((records) => { if (!controller.signal.aborted) setResults(records); })
                .catch(() => { if (!controller.signal.aborted) { setResults([]); setFailed(true); } })
                .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        }, term ? 250 : 0);
        return () => { controller.abort(); window.clearTimeout(timer); };
    }, [activeOnly, entity, open, term]);

    // The records this person opened last, offered before they type anything.
    const recent = React.useMemo<PickedRecord[]>(
        () => (open && entity !== "user" ? getRecentRecords().filter((entry) => entry.type === entity).slice(0, 5).map((entry) => ({ id: entry.id, label: entry.label })) : []),
        [entity, open],
    );
    const showRecent = !term.trim() && recent.length > 0;
    const listed = showRecent ? results.filter((record) => !recent.some((entry) => entry.id === record.id)) : results;

    const noun = entity === "user" ? "user" : entity;
    const option = (record: PickedRecord) => (
        <CommandItem key={record.id} value={record.id} onSelect={() => choose(record)}>
            <Check className={cn("size-4 shrink-0", record.id === value ? "opacity-100" : "opacity-0")} />
            <span className="min-w-0 flex-1">
                <span className="block truncate">{record.label}</span>
                {record.detail ? <span className="block truncate text-xs text-muted-foreground">{record.detail}</span> : null}
            </span>
        </CommandItem>
    );
    const choose = (record: PickedRecord | null) => {
        if (keepSelection) setSelected(record);
        onChange(record?.id ?? null, record);
        setOpen(false);
        setTerm("");
    };

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button
                    id={id}
                    type="button"
                    variant="outline"
                    role="combobox"
                    aria-expanded={open}
                    aria-invalid={invalid || undefined}
                    aria-describedby={describedBy}
                    disabled={disabled}
                    className={cn("w-full justify-between border-input px-3 font-normal aria-invalid:border-destructive", className)}
                >
                    <span className={cn("truncate", !selected && "text-subtle-foreground")}>{selected?.label ?? placeholder ?? `Choose ${withArticle(noun)}`}</span>
                    <ChevronsUpDown className="size-4 shrink-0 opacity-60" />
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-[var(--radix-popover-trigger-width)] min-w-64 p-0" align="start">
                <Command shouldFilter={false}>
                    <CommandInput value={term} onValueChange={setTerm} placeholder={`Search ${noun}s…`} />
                    <CommandList>
                        {loading ? (
                            <div role="status" className="flex items-center gap-2 px-3 py-4 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Searching…</div>
                        ) : failed ? (
                            <div role="alert" className="px-3 py-4 text-sm text-destructive">Couldn&apos;t search {noun}s. Try again.</div>
                        ) : (
                            <CommandEmpty>No {noun}s match.</CommandEmpty>
                        )}
                        {!loading && !failed && showRecent ? <CommandGroup heading="Recently opened">{recent.map(option)}</CommandGroup> : null}
                        {!loading && !failed && (
                            <CommandGroup heading={showRecent && listed.length ? `All ${entity === "opportunity" ? "opportunities" : `${noun}s`}` : undefined}>
                                {allowClear && selected ? (
                                    <CommandItem value="__clear__" onSelect={() => choose(null)} className="text-muted-foreground">No {noun}</CommandItem>
                                ) : null}
                                {listed.map(option)}
                            </CommandGroup>
                        )}
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
}

type PickRequest = { entity: PickableEntity; title: string; description?: string; label: string; confirmLabel: string; excludeId?: string };
type PendingPick = PickRequest & { resolve: (record: PickedRecord | null) => void };

// A dialog that asks for one record, e.g. "Transfer owner" (replaces a prompt for a raw user id).
// Resolves the picked record, or null on Cancel.
export function usePickRecordDialog(): [React.ReactNode, (request: PickRequest) => Promise<PickedRecord | null>] {
    const [pending, setPending] = React.useState<PendingPick | null>(null);
    const [picked, setPicked] = React.useState<PickedRecord | null>(null);

    const ask = React.useCallback((request: PickRequest) => new Promise<PickedRecord | null>((resolve) => {
        setPicked(null);
        setPending((current) => {
            current?.resolve(null);
            return { ...request, resolve };
        });
    }), []);

    const finish = (record: PickedRecord | null) => {
        pending?.resolve(record);
        setPending(null);
    };
    const sameAsExcluded = !!picked && picked.id === pending?.excludeId;

    const element = (
        <StandardDialog
            open={!!pending}
            onClose={() => finish(null)}
            title={pending?.title ?? ""}
            subtitle={pending?.description}
            maxWidth="xs"
            actions={
                <>
                    <Button variant="outline" onClick={() => finish(null)}>Cancel</Button>
                    <Button disabled={!picked || sameAsExcluded} onClick={() => finish(picked)}>{pending?.confirmLabel}</Button>
                </>
            }
        >
            {pending ? (
                <div className="space-y-1.5 pb-1">
                    <Label htmlFor="pick-record-dialog">{pending.label}</Label>
                    <RecordPicker id="pick-record-dialog" entity={pending.entity} value={picked?.id} allowClear={false} onChange={(_, record) => setPicked(record)} />
                    {sameAsExcluded ? <p className="text-xs text-destructive">{pending.entity === "user" ? "Choose someone else; this is the current owner." : `Choose another ${pending.entity}; this is the one you have open.`}</p> : null}
                </div>
            ) : null}
        </StandardDialog>
    );

    return [element, ask];
}

export function togglePicked(ids: string[], id: string, picked: boolean): string[] {
    if (picked) return ids.includes(id) ? ids : [...ids, id];
    return ids.filter((existing) => existing !== id);
}

// Several leads or opportunities: chosen ones as removable chips, plus a search to add more.
export function RecordMultiPicker({ entity, value, onChange, id, placeholder, max = 500 }: {
    entity: "lead" | "opportunity";
    value: string[];
    onChange: (ids: string[]) => void;
    id?: string;
    placeholder?: string;
    max?: number;
}) {
    const [labels, setLabels] = React.useState<Record<string, string>>({});
    React.useEffect(() => {
        const missing = value.filter((recordId) => !labels[recordId]);
        if (!missing.length) return;
        let cancelled = false;
        Promise.all(missing.map((recordId) => fetchOne(entity, recordId))).then((records) => {
            if (cancelled) return;
            setLabels((current) => ({ ...current, ...Object.fromEntries(missing.map((recordId, index) => [recordId, records[index]?.label ?? "Record not available"])) }));
        });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [entity, value.join(",")]);
    return (
        <div className="min-w-0 space-y-2">
            {value.length ? (
                <ul className="flex flex-wrap gap-1.5" aria-label={`Chosen ${entity}s`}>
                    {value.map((recordId) => (
                        <li key={recordId} className="flex max-w-full items-center gap-1 rounded-md border bg-muted px-2 py-0.5 text-sm">
                            <span className="truncate">{labels[recordId] ?? "Loading…"}</span>
                            <button type="button" className="rounded p-0.5 hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Remove ${labels[recordId] ?? entity}`} onClick={() => onChange(togglePicked(value, recordId, false))}>×</button>
                        </li>
                    ))}
                </ul>
            ) : null}
            <RecordPicker
                id={id}
                entity={entity}
                value={null}
                keepSelection={false}
                allowClear={false}
                disabled={value.length >= max}
                placeholder={placeholder ?? `Add ${withArticle(entity)}`}
                onChange={(picked, record) => {
                    if (!picked) return;
                    if (record) setLabels((current) => ({ ...current, [picked]: record.label }));
                    onChange(togglePicked(value, picked, true));
                }}
            />
        </div>
    );
}
