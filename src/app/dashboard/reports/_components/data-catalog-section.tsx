"use client";

import { useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { OBJECT_LABELS, formatFieldLabel } from "@/lib/report-fields";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { cn } from "@/lib/utils";

// The records and fields the report builder and metrics can use (GET /reports/query), by the names
// people see there. Ids are left out, as they are in the builder. One screen (settings standard, 24 Dec
// 2026): the records on the left, the fields of the chosen one on the right, and one box that finds a
// record or a field by name. It was a grid of 24 cards, 1.4 screens long.
export function DataCatalogSection() {
    const [catalog, setCatalog] = useState<Record<string, string[]>>({});
    const [state, setState] = useState<"loading" | "error" | "ready">("loading");
    const [search, setSearch] = useState("");
    const [chosen, setChosen] = useState<string | null>(null);
    const load = () => {
        apiFetch<{ objects?: Record<string, string[]> }>("/reports/query")
            .then((data) => { setCatalog(data.objects ?? {}); setState("ready"); })
            .catch(() => setState("error"));
    };
    useEffect(load, []);

    const objects = useMemo(() => Object.entries(catalog)
        .map(([object, fields]) => ({ object, label: OBJECT_LABELS[object], fields: fields.filter((field) => field !== "id" && !field.endsWith("Id")).map(formatFieldLabel) }))
        .filter((item) => item.label && item.fields.length), [catalog]);
    const wanted = search.trim().toLowerCase();
    // A record whose own name matches keeps all its fields; otherwise only the fields that match.
    const found = useMemo(() => !wanted ? objects : objects
        .map((item) => (item.label.toLowerCase().includes(wanted) ? item : { ...item, fields: item.fields.filter((field) => field.toLowerCase().includes(wanted)) }))
        .filter((item) => item.fields.length), [objects, wanted]);

    if (state === "loading") return <Skeleton className="h-64 w-full rounded-xl" />;
    if (state === "error") return <ErrorState description="The list could not be loaded." onRetry={() => { setState("loading"); load(); }} />;
    if (!objects.length) return <EmptyState title="Nothing to show" />;
    const current = found.find((item) => item.object === chosen) ?? found[0] ?? null;

    return (
        <div className="min-w-0 max-w-5xl space-y-3">
            <div className="relative w-full max-w-xs">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <Input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Find a record or a field" aria-label="Find a record or a field" className="pl-8" />
            </div>
            {!current ? <EmptyState kind="no-match" variant="inline" title={`Nothing matches “${search.trim()}”`} /> : (
                <Card className="grid gap-0 overflow-hidden py-0 md:grid-cols-[minmax(0,260px)_minmax(0,1fr)] md:divide-x max-md:divide-y">
                    <ul aria-label="Records" className="max-h-52 overflow-y-auto md:max-h-[calc(100dvh-13rem)]">
                        {found.map((item) => (
                            <li key={item.object}>
                                <button type="button" aria-current={item.object === current.object ? "true" : undefined} onClick={() => setChosen(item.object)}
                                    className={cn("flex h-8 w-full items-center justify-between gap-2 px-3 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", item.object === current.object && "bg-selected font-medium")}>
                                    <span className="min-w-0 truncate">{item.label}</span>
                                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{item.fields.length}</span>
                                </button>
                            </li>
                        ))}
                    </ul>
                    <section aria-label={`Fields of ${current.label}`} className="min-w-0 p-4">
                        <h2 className="text-sm font-semibold">{current.label}</h2>
                        <p className="mb-2 text-xs text-muted-foreground">{current.fields.length} {wanted && !current.label.toLowerCase().includes(wanted) ? (current.fields.length === 1 ? "field matches" : "fields match") : current.fields.length === 1 ? "field" : "fields"}</p>
                        <ul className="columns-2 gap-x-6 text-sm lg:columns-3">
                            {current.fields.map((field) => <li key={field} className="break-inside-avoid py-0.5">{field}</li>)}
                        </ul>
                    </section>
                </Card>
            )}
        </div>
    );
}
