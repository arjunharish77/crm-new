"use client";

import { useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import type { ColumnDef } from "@tanstack/react-table";
import { Bot, Download, ListFilter } from "lucide-react";
import { toast } from "sonner";
import { ListToolbar, type FilterChip } from "@/components/common/list-toolbar";
import { DescriptionList } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useUrlPaging } from "@/hooks/use-url-paging";
import { useUrlState } from "@/hooks/use-url-state";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { MCP_LEVEL_WORDS, MCP_OUTCOME_WORDS, askedName, askedValue, levelWords, outcomeWords, recordCountWords, recordWord } from "@/lib/mcp/words";
import { RangeNote, RangePicker, useActivityFetch, useActivityRange, usePeopleOptions } from "../../security/activity-shared";
import { useReloadWhenShown, type TabProps } from "./shared";

type Entry = {
    id: string; at: string; who: string; isAgent: boolean; app: string | null; tool: string; level: string; outcome: string;
    asked: Record<string, unknown>; recordType: string | null; recordCount: number; records: Array<{ type: string; href: string }>;
};
type Page = { data: Entry[]; total: number; totalIsCapped: boolean; range: { from: string } };

const RESULTS = Object.entries(MCP_OUTCOME_WORDS).map(([value, { label }]) => ({ value, label }));
const LEVELS = Object.entries(MCP_LEVEL_WORDS).map(([value, label]) => ({ value, label }));
const LINK = "rounded-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const whoText = (entry: Entry) => (entry.isAgent ? `${entry.who} (agent)` : entry.who);
const askedText = (entry: Entry) => Object.keys(entry.asked).map(askedName).join(", ");

async function download(query: string) {
    const response = await fetch(`/api/settings/ai-apps/activity/export?${query}`);
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body?.message || "The file couldn't be made.");
    }
    const name = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? "ai-app-activity.csv";
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// Decision 10: which records were used and when. A record is named by its kind and a link only: the name is
// seen on the record's own page, by whoever may open it.
export function ActivityTab({ overview, shown }: TabProps) {
    const range = useActivityRange();
    const [person, setPerson] = useUrlState<string>("person", "");
    const [app, setApp] = useUrlState<string>("app", "");
    const [result, setResult] = useUrlState<string>("result", "", { allowed: ["", ...RESULTS.map((option) => option.value)] });
    const [level, setLevel] = useUrlState<string>("level", "", { allowed: ["", ...LEVELS.map((option) => option.value)] });
    const { paging, ready, firstPage, changePaging } = useUrlPaging();
    const people = usePeopleOptions(person);
    const apps = useMemo(() => overview.apps.map((entry) => ({ value: entry.id, label: entry.name })), [overview.apps]);
    const [open, setOpen] = useState<Entry | null>(null);
    const [exporting, setExporting] = useState(false);

    const filters = useMemo(() => {
        if (!ready || !range.query) return null;
        const params = new URLSearchParams(range.query);
        for (const [name, value] of Object.entries({ person, app, result, level })) if (value) params.set(name, value);
        return params.toString();
    }, [ready, range.query, person, app, result, level]);
    const list = useActivityFetch<Page>(filters ? `/settings/ai-apps/activity?${filters}&page=${paging.page + 1}&limit=${paging.pageSize}` : null);
    useReloadWhenShown(shown, list.retry);

    const change = (apply: () => void) => { apply(); firstPage(); };
    const clear = () => change(() => { setPerson(""); setApp(""); setResult(""); setLevel(""); });
    const chip = (id: string, title: string, value: string, options: Array<{ value: string; label: string }>, reset: (value: string) => void): FilterChip[] =>
        (value ? [{ id, label: `${title}: ${options.find((option) => option.value === value)?.label ?? "not found"}`, onRemove: () => change(() => reset("")) }] : []);
    const chips = [
        ...chip("person", "Person", person, people, setPerson), ...chip("app", "App", app, apps, setApp),
        ...chip("result", "Result", result, RESULTS, setResult), ...chip("level", "Kind", level, LEVELS, setLevel),
    ];
    const exportFile = async () => {
        if (!filters) return;
        setExporting(true);
        try { await download(filters); } catch (error) { toast.error((error as Error).message); } finally { setExporting(false); }
    };

    const records = (entry: Entry) => {
        const words = recordCountWords(entry.recordType, entry.recordCount);
        if (!words) return <span className="text-muted-foreground">—</span>;
        // One record opens at once; several are listed in the window.
        if (entry.records.length === 1 && entry.recordCount === 1) return <HoverLink href={entry.records[0].href} className={LINK}>{recordWord(entry.records[0].type)}</HoverLink>;
        return entry.records.length ? <button type="button" className={LINK} onClick={() => setOpen(entry)}>{words}</button> : <span>{words}</span>;
    };
    const columns: ColumnDef<Entry, any>[] = [
        { id: "when", header: "When", size: 175, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums text-muted-foreground">{formatWorkspaceDateTime(row.original.at)}</span> },
        { id: "who", header: "Who", size: 170, cell: ({ row }) => <span className="block truncate font-medium" title={whoText(row.original)}>{whoText(row.original)}</span> },
        { id: "app", header: "App", size: 110, cell: ({ row }) => <span className="block truncate">{row.original.app ?? "—"}</span> },
        { id: "what", header: "What", size: 230, cell: ({ row }) => <button type="button" className={`${LINK} block max-w-full truncate text-left`} title={`${row.original.tool}: show details`} onClick={() => setOpen(row.original)}>{row.original.tool}</button> },
        { id: "result", header: "Result", size: 150, cell: ({ row }) => <StatusBadge tone={outcomeWords(row.original.outcome).tone}>{outcomeWords(row.original.outcome).label}</StatusBadge> },
        { id: "records", header: "Records", size: 130, cell: ({ row }) => records(row.original) },
        { id: "asked", header: "Asked for", size: 200, cell: ({ row }) => <span className="block truncate text-muted-foreground" title={askedText(row.original)}>{askedText(row.original) || "—"}</span> },
        { id: "kind", header: "Kind", size: 140, cell: ({ row }) => levelWords(row.original.level) },
    ];

    return (
        <div className="space-y-2">
            <RangeNote range={range} usedFrom={list.data?.range.from} />
            <DataTable
                columns={columns}
                data={list.data?.data ?? []}
                getRowId={(entry) => entry.id}
                loading={list.loading}
                error={list.failed ? "We couldn't load the activity." : null}
                onRetry={list.retry}
                manualPagination
                totalItems={list.data?.total ?? 0}
                pageIndex={paging.page}
                pageSize={paging.pageSize}
                pageSizeOptions={[25, 50, 100]}
                onPaginationChange={changePaging}
                storageKey="ai-apps-activity"
                fixedLayout
                toolbarActions={
                    <ListToolbar
                        besideQuickFilters={<RangePicker range={{ ...range, setFrom: (day) => change(() => range.setFrom(day)), setTo: (day) => change(() => range.setTo(day)) }} />}
                        chips={chips}
                        onClearAll={clear}
                        actions={
                            <>
                                <Popover>
                                    <PopoverTrigger asChild><Button variant="outline" size="sm"><ListFilter className="size-4" />Filters{chips.length ? <span className="rounded-full bg-muted px-1.5 text-xs tabular-nums">{chips.length}</span> : null}</Button></PopoverTrigger>
                                    <PopoverContent align="end" className="w-[min(30rem,calc(100vw-2rem))] p-3">
                                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                            <div className="space-y-1"><Label htmlFor="ai-activity-person">Person</Label><OptionSelect id="ai-activity-person" emptyLabel="Anyone" value={person} options={people} onValueChange={(value) => change(() => setPerson(value))} /></div>
                                            <div className="space-y-1"><Label htmlFor="ai-activity-app">App</Label><OptionSelect id="ai-activity-app" emptyLabel="Any app" value={app} options={apps} onValueChange={(value) => change(() => setApp(value))} /></div>
                                            <div className="space-y-1"><Label htmlFor="ai-activity-result">Result</Label><OptionSelect id="ai-activity-result" emptyLabel="Any result" value={result} options={RESULTS} onValueChange={(value) => change(() => setResult(value))} /></div>
                                            <div className="space-y-1"><Label htmlFor="ai-activity-level">Kind</Label><OptionSelect id="ai-activity-level" emptyLabel="Read and changes" value={level} options={LEVELS} onValueChange={(value) => change(() => setLevel(value))} /></div>
                                        </div>
                                    </PopoverContent>
                                </Popover>
                                <Button variant="outline" size="sm" onClick={() => void exportFile()} isLoading={exporting} disabled={!list.data?.total}><Download className="size-4" />Export</Button>
                            </>
                        }
                    />
                }
                mobileCard={(entry) => (
                    <span className="block space-y-1 text-sm">
                        <span className="flex flex-wrap items-center gap-2"><StatusBadge tone={outcomeWords(entry.outcome).tone}>{outcomeWords(entry.outcome).label}</StatusBadge><button type="button" className={`${LINK} min-w-0 break-words text-left`} onClick={() => setOpen(entry)}>{entry.tool}</button></span>
                        <span className="block break-words">{[whoText(entry), entry.app].filter(Boolean).join(" · ")}</span>
                        <span className="block text-xs text-muted-foreground">{[formatWorkspaceDateTime(entry.at), recordCountWords(entry.recordType, entry.recordCount)].filter(Boolean).join(" · ")}</span>
                    </span>
                )}
                emptyState={chips.length ? { title: "Nothing matches", description: "Try other filters or dates.", kind: "no-match", action: <Button variant="outline" onClick={clear}>Clear filters</Button> }
                    : { title: "Nothing in these dates", description: "Each time an AI app or agent uses the CRM, it shows here.", icon: <Bot /> }}
            />
            {list.data?.totalIsCapped && !list.loading ? <p className="text-sm text-muted-foreground">Showing the newest {list.data.total.toLocaleString("en-IN")} entries. Choose fewer days to see older ones.</p> : null}
            <StandardDialog open={!!open} onClose={() => setOpen(null)} title={open?.tool ?? ""} subtitle={open ? `${whoText(open)} · ${formatWorkspaceDateTime(open.at)}` : undefined} actions={<Button variant="outline" onClick={() => setOpen(null)}>Close</Button>}>
                {open ? <EntryDetails entry={open} /> : null}
            </StandardDialog>
        </div>
    );
}

function EntryDetails({ entry }: { entry: Entry }) {
    const asked = Object.entries(entry.asked);
    const more = entry.recordCount - entry.records.length;
    return (
        <div className="space-y-3">
            <DescriptionList items={[
                { label: "App", value: entry.app },
                { label: "Result", value: outcomeWords(entry.outcome).label },
                { label: "Kind", value: levelWords(entry.level) },
                { label: "Records", value: recordCountWords(entry.recordType, entry.recordCount) || "None" },
            ]} />
            {entry.records.length ? (
                <div className="space-y-1">
                    <h3 className="text-sm font-semibold">Open a record</h3>
                    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-sm">{entry.records.map((record, index) => <li key={record.href}><HoverLink href={record.href} className={LINK}>{recordWord(record.type)}{entry.records.length > 1 ? ` ${index + 1}` : ""}</HoverLink></li>)}</ul>
                    {more > 0 ? <p className="text-xs text-muted-foreground">{more.toLocaleString("en-IN")} more without a link.</p> : null}
                </div>
            ) : null}
            {asked.length ? (
                <div className="space-y-1">
                    <h3 className="text-sm font-semibold">Asked for</h3>
                    <DescriptionList items={asked.map(([name, value]) => ({ label: askedName(name), value: askedValue(value) }))} />
                </div>
            ) : null}
        </div>
    );
}
