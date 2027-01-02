"use client";

import { HoverLink } from "@/components/common/hover-link";
import { useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Hourglass, Send, X } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ListToolbar } from "@/components/common/list-toolbar";
import { SelectionBar } from "@/components/common/selection-bar";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { useRowTicks } from "@/hooks/use-row-ticks";
import { useUrlPaging } from "@/hooks/use-url-paging";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { HOLD_HOURS, type HeldEntry, type HeldList } from "@/lib/entry-hold";
import { useActivityFetch } from "../activity-shared";

const PATH = "/settings/security/held-contact";
type Kind = "ALL" | "MESSAGE" | "CALL";
type Answer = { decided: number; later: number; went: number; failed: string[]; leftOut: number };
const things = (count: number, kind: Kind) => `${count.toLocaleString("en-IN")} ${kind === "ALL" ? (count === 1 ? "message or call" : "messages and calls") : `${kind === "CALL" ? "call" : "message"}${count === 1 ? "" : "s"}`}`;

const HIDDEN = "It shows a field that is hidden from you. Another admin can release it, or you drop it.";
const stays = (count: number) => (count === 1 ? "1 message stays: it shows a field that is hidden from you. Another admin can release it, or you drop it." : `${count.toLocaleString("en-IN")} messages stay: they show a field that is hidden from you. Another admin can release them, or you drop them.`);

/** What waits, and releasing or dropping one, the ticked ones, or all that fit the filter. */
export function WaitingPart() {
    const confirm = useConfirm();
    const [kind, setKind] = useUrlState<Kind>("kind", "ALL", { allowed: ["ALL", "MESSAGE", "CALL"] });
    /** "FORM:<id>" or "PORTAL:<id>". */
    const [place, setPlace] = useUrlState<string>("from", "");
    const { paging, ready, firstPage, changePaging } = useUrlPaging();
    const [isBusy, setBusy] = useState(false);
    const filter = useMemo(() => ({ ...(kind === "ALL" ? {} : { kind }), ...(place ? { source: place.slice(0, place.indexOf(":")), sourceId: place.slice(place.indexOf(":") + 1) } : {}) }), [kind, place]);
    const request = useMemo(() => new URLSearchParams({ ...filter, page: String(paging.page + 1), limit: String(paging.pageSize) }).toString(), [filter, paging.page, paging.pageSize]);
    const list = useActivityFetch<HeldList>(ready ? `${PATH}?${request}` : null);
    const rows = useMemo(() => list.data?.entries ?? [], [list.data]), total = list.data?.total ?? 0;
    const ticks = useRowTicks({ rows, total, listPath: PATH, request });
    const change = (apply: () => void) => { apply(); firstPage(); };

    const decide = async (decision: "RELEASE" | "DROP", which: { ids: string[] } | "all") => {
        const ids = which === "all" ? null : which.ids, count = ids ? ids.length : total;
        const one = ids?.length === 1 ? rows.find((row) => row.id === ids[0]) : null;
        const what = things(count, one ? one.kind : kind), isRelease = decision === "RELEASE";
        const agreed = await confirm({
            title: `${isRelease ? "Release" : "Drop"} ${what}?`,
            description: isRelease
                ? "They go on as usual: blocked numbers, stop requests and calling hours still count. They don't count towards today's limit." + (rows.some((row) => row.isHidden) ? " Messages that show a field hidden from you stay." : "")
                : "Nothing is sent or called. The leads stay, and each lead's page shows that it was dropped. This can't be undone.",
            confirmLabel: `${isRelease ? "Release" : "Drop"} ${count === 1 ? "it" : count.toLocaleString("en-IN")}`, destructive: !isRelease,
        });
        if (!agreed) return;
        setBusy(true);
        try {
            const done: Answer = { decided: 0, later: 0, went: 0, failed: [], leftOut: 0 };
            // The server takes 200 chosen ones at once.
            const parts = ids ? Array.from({ length: Math.ceil(ids.length / 200) }, (_, at) => ({ ids: ids.slice(at * 200, at * 200 + 200) })) : [{ all: { ...filter, until: list.data!.until } }];
            for (const part of parts) {
                const answer = await apiFetch<Answer>(PATH, { method: "POST", body: JSON.stringify({ decision, ...part }) });
                done.decided += answer.decided; done.later += answer.later; done.failed.push(...answer.failed); done.leftOut += answer.leftOut;
            }
            ticks.clear();
            const said = isRelease ? "released" : "dropped";
            // In the same sentence, so that it isn't hidden behind the good news.
            const left = done.leftOut ? stays(done.leftOut) : "";
            if (!done.decided) { if (left) toast.warning(left); else toast.info("Somebody else decided about this already"); }
            else if (done.failed.length) toast.warning(`${things(done.failed.length, one ? one.kind : kind)} couldn't go out: ${[...new Set(done.failed)].slice(0, 2).join("; ")}.${done.decided > done.failed.length ? ` The other ${(done.decided - done.failed.length).toLocaleString("en-IN")} ${done.decided - done.failed.length === 1 ? "was" : "were"} ${said}.` : ""}${left && ` ${left}`}`);
            else {
                const text = `${things(done.decided, one ? one.kind : kind)} ${said}${done.later && isRelease ? ". They go out over the next minutes" : ""}`;
                if (left) toast.warning(`${text}. ${left}`); else toast.success(text);
            }
        } catch (error) {
            toast.error((error as Error)?.message || "This couldn't be done. Try again.");
        } finally {
            setBusy(false);
            list.retry();
        }
    };

    const actions = (row: HeldEntry) => (
        <span className="flex items-center justify-end gap-1">
            <Button type="button" variant="ghost" size="icon-sm" disabled={isBusy || row.isHidden} title={row.isHidden ? HIDDEN : "Release"} aria-label={`Release: ${row.what}, ${row.who}${row.isHidden ? `. ${HIDDEN}` : ""}`} onClick={() => void decide("RELEASE", { ids: [row.id] })}><Send className="size-4" /></Button>
            <Button type="button" variant="ghost" size="icon-sm" disabled={isBusy} title="Drop" aria-label={`Drop: ${row.what}, ${row.who}`} onClick={() => void decide("DROP", { ids: [row.id] })}><X className="size-4" /></Button>
        </span>
    );
    const columns = useMemo<ColumnDef<HeldEntry, unknown>[]>(() => [
        { id: "what", header: "What", size: 188, cell: ({ row }) => <span className="block truncate" title={[row.original.what, row.original.isHidden ? HIDDEN : row.original.text].filter(Boolean).join("\n")}>{row.original.what}{row.original.isHidden ? <span className="text-muted-foreground"> · Hidden from you</span> : row.original.text ? <span className="text-muted-foreground"> · {row.original.text}</span> : null}</span> },
        { id: "who", header: "Lead", size: 112, cell: ({ row }) => <Who entry={row.original} /> },
        { id: "to", header: "To", size: 145, cell: ({ row }) => <span className="block truncate" title={row.original.to}>{row.original.to}</span> },
        { id: "by", header: "Started by", size: 120, cell: ({ row }) => <span className="block truncate" title={row.original.by}>{row.original.by.replace(/^(Automation|Journey): /, "")}</span> },
        { id: "from", header: "From", size: 115, cell: ({ row }) => <span className="block truncate" title={`${row.original.source === "FORM" ? "Form" : "Portal"}: ${row.original.from}`}>{row.original.from}</span> },
        { id: "since", header: "Waiting since", size: 112, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums text-muted-foreground" title={formatWorkspaceDateTime(row.original.createdAt)}>{formatWorkspaceDate(row.original.createdAt)}</span> },
        { id: "left", header: "Time left", size: 98, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums text-muted-foreground" title={`Dropped on ${formatWorkspaceDateTime(row.original.expiresAt)}`}>{timeLeft(row.original.expiresAt)}</span> },
    ], []);

    const waiting = list.data?.waiting, places = list.data?.places ?? [];
    const placeOptions = places.map((entry) => ({ value: `${entry.source}:${entry.sourceId}`, label: `${entry.source === "FORM" ? "Form" : "Portal"}: ${entry.name} (${entry.waiting.toLocaleString("en-IN")})` }));
    const isFiltered = kind !== "ALL" || !!place;
    return (
        <>
            <DataTable
                columns={columns}
                data={rows}
                getRowId={(row) => row.id}
                loading={list.loading && !list.data}
                error={list.failed ? "We couldn't load the list." : null}
                onRetry={list.retry}
                manualPagination
                totalItems={total}
                pageIndex={paging.page}
                pageSize={paging.pageSize}
                pageSizeOptions={[25, 50, 100]}
                onPaginationChange={changePaging}
                storageKey="held-contact"
                fixedLayout
                {...ticks.table}
                rowActions={actions}
                toolbarActions={
                    <ListToolbar
                        quickFilters={[
                            { value: "ALL", label: "All", count: waiting ? waiting.MESSAGE + waiting.CALL : undefined },
                            { value: "MESSAGE", label: "Messages", count: waiting?.MESSAGE },
                            { value: "CALL", label: "Calls", count: waiting?.CALL },
                        ] as const}
                        quickFilter={kind}
                        onQuickFilterChange={(next) => change(() => setKind(next))}
                        besideQuickFilters={places.length || place ? <OptionSelect aria-label="Form or portal" className="w-full sm:w-64" emptyLabel="Every form and portal" value={place} onValueChange={(next) => change(() => setPlace(next))} options={place && !placeOptions.some((option) => option.value === place) ? [...placeOptions, { value: place, label: "Nothing waits from here" }] : placeOptions} /> : null}
                        actions={total ? (
                            <>
                                <Button type="button" variant="outline" disabled={isBusy} onClick={() => void decide("RELEASE", "all")}>Release all {total.toLocaleString("en-IN")}</Button>
                                <Button type="button" variant="outline" disabled={isBusy} className="text-destructive" onClick={() => void decide("DROP", "all")}>Drop all {total.toLocaleString("en-IN")}</Button>
                            </>
                        ) : null}
                    />
                }
                mobileCard={(row) => (
                    <span className="block min-w-0 space-y-0.5 text-sm">
                        <span className="block break-words font-medium">{row.what}</span>
                        <span className="block break-words"><Who entry={row} /></span>
                        {row.isHidden ? <span className="block break-words text-xs text-muted-foreground">{HIDDEN}</span> : null}
                        <span className="block break-words text-xs text-muted-foreground">{row.to} · {row.by}</span>
                        <span className="block break-words text-xs text-muted-foreground">{row.source === "FORM" ? "Form" : "Portal"}: {row.from} · dropped on {formatWorkspaceDateTime(row.expiresAt)}</span>
                    </span>
                )}
                emptyState={isFiltered
                    ? { title: "Nothing waits here", description: "Choose another form or portal, or show all.", kind: "no-match", action: <Button variant="outline" onClick={() => change(() => { setKind("ALL"); setPlace(""); })}>Show all</Button> }
                    : { icon: <Hourglass />, title: "Nothing waits", description: `When entries without a code set off more than your daily limit, the rest waits here for ${HOLD_HOURS} hours.` }}
            />
            <SelectionBar {...ticks.bar} actions={[
                { label: "Release", icon: <Send className="size-4" />, disabled: isBusy, onClick: () => void decide("RELEASE", ticks.all ? "all" : { ids: ticks.ids }) },
                { label: "Drop", icon: <X className="size-4" />, destructive: true, disabled: isBusy, onClick: () => void decide("DROP", ticks.all ? "all" : { ids: ticks.ids }) },
            ]} />
        </>
    );
}

/** "71 hours", and in the last hour "12 min". */
function timeLeft(until: string) {
    const minutes = Math.max(1, Math.round((new Date(until).getTime() - Date.now()) / 60_000));
    return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} ${minutes < 120 ? "hour" : "hours"}`;
}

function Who({ entry }: { entry: HeldEntry }) {
    return entry.href ? <HoverLink href={entry.href} title={entry.who} className="block truncate font-medium text-primary hover:underline">{entry.who}</HoverLink> : <span className="block truncate">{entry.who}</span>;
}
