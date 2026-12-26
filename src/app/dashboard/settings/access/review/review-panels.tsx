"use client";

import { useEffect, useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { RecordPicker } from "@/components/common/record-picker";
import { DescriptionList } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { DataTable } from "@/components/ui/data-table";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { apiFetch } from "@/lib/api";
import {
    ACTION_WORDS, FIELD_ACCESS_WORDS, TEMPLATE_ACTIONS, countText, lineExportText,
    type AccessReview, type FieldGroup, type PeoplePage, type RecordsReview, type ReviewLine, type ReviewTone, type TypeRow, type WhyAnswer,
} from "@/lib/access-review";
import type { StatusTone } from "@/lib/display/status";

// The parts of the access check page. Everything shown was worked out on the server; nothing here
// decides access.

const count = (value: number) => value.toLocaleString("en-IN");
const BOX = "overflow-hidden rounded-xl border bg-card";
// Green for allowed, amber for allowed in part, grey for not allowed (red is kept for errors).
const TONE: Record<ReviewTone, StatusTone> = { ok: "success", limited: "warning", off: "neutral", info: "info" };

/** One answer from the API. A newer question drops the older one's answer. */
export function useReviewFetch<T>(endpoint: string | null) {
    const [state, setState] = useState<{ endpoint: string | null; data: T | null; failed: boolean; missing: boolean }>({ endpoint: null, data: null, failed: false, missing: false });
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        if (!endpoint) return;
        const controller = new AbortController();
        apiFetch<T>(endpoint, { signal: controller.signal })
            .then((data) => { if (!controller.signal.aborted) setState({ endpoint, data, failed: false, missing: false }); })
            .catch((error) => { if (!controller.signal.aborted) setState({ endpoint, data: null, failed: true, missing: error?.status === 404 }); });
        return () => controller.abort();
    }, [endpoint, attempt]);
    // An answer to another question is no answer: show loading until this one's arrives.
    const current = state.endpoint === endpoint ? state : null;
    return { data: current?.data ?? null, loading: !!endpoint && !current, failed: !!current?.failed, missing: !!current?.missing, retry: () => setAttempt((value) => value + 1) };
}

function Answer({ line }: { line: Pick<ReviewLine, "value" | "tone" | "detail"> }) {
    return (
        <span className="flex min-w-0 items-center gap-2" title={line.detail ? `${line.value}: ${line.detail}` : line.value}>
            {line.tone === "info" ? <span className="shrink-0 font-medium">{line.value}</span> : <StatusBadge tone={TONE[line.tone]} label={line.value} />}
            {line.detail ? <span className="min-w-0 truncate text-muted-foreground">{line.detail}</span> : null}
        </span>
    );
}

/** What, the answer, and the setting it comes from. */
export function LinesPanel({ lines, what, exportName }: { lines: ReviewLine[]; what: string; exportName: string }) {
    return (
        <div className={BOX}>
            <Table exportName={exportName} data-phone-cards>
                <TableHeader>
                    <TableRow><TableHead>{what}</TableHead><TableHead>Access</TableHead><TableHead>Decided by</TableHead></TableRow>
                </TableHeader>
                <TableBody>
                    {lines.map((line) => (
                        <TableRow key={line.key}>
                            <TableCell className="font-medium">{line.label}</TableCell>
                            <TableCell data-label="Access" className="max-w-[34rem]" data-export={lineExportText(line)}><Answer line={line} /></TableCell>
                            <TableCell data-label="Decided by" className="max-w-[26rem] truncate text-muted-foreground" title={line.from}>{line.from}</TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </div>
    );
}

// ----------------------------------------------------------------------------------------- records

type Person = PeoplePage["people"][number];

export function RecordsPanel({ personId, records }: { personId: string; records: RecordsReview }) {
    const [paging, setPaging] = useState({ pageIndex: 0, pageSize: 25 });
    const [search, setSearch] = useState("");
    const term = useDebouncedValue(search.trim(), 300);
    // A new search starts at the first page.
    const [searched, setSearched] = useState(term);
    if (searched !== term) { setSearched(term); setPaging((current) => ({ ...current, pageIndex: 0 })); }
    const endpoint = useMemo(() => {
        const params = new URLSearchParams({ page: String(paging.pageIndex + 1), limit: String(paging.pageSize) });
        if (term) params.set("q", term);
        return `/admin/users/${encodeURIComponent(personId)}/access-review/people?${params.toString()}`;
    }, [personId, paging.pageIndex, paging.pageSize, term]);
    const people = useReviewFetch<PeoplePage>(endpoint);
    // The rows of the last answer stay on screen while the next page loads.
    const [shown, setShown] = useState<PeoplePage | null>(null);
    if (people.data && people.data !== shown) setShown(people.data);

    const columns = useMemo<ColumnDef<Person, any>[]>(() => [
        { id: "name", header: "Person", size: 260, cell: ({ row }) => (
            <span className="flex min-w-0 items-center gap-2" title={`${row.original.name} ${row.original.email}`}>
                <span className="min-w-0 truncate font-medium">{row.original.name}</span>
                {row.original.active ? null : <StatusBadge tone="neutral" label="Switched off" />}
            </span>
        ) },
        { id: "team", header: "Team", size: 180, cell: ({ row }) => <span className="block truncate text-muted-foreground">{row.original.teamName ?? "No team"}</span> },
        { id: "why", header: "Why they see their records", size: 280, cell: ({ row }) => <span className="block truncate" title={row.original.why}>{row.original.why}</span> },
    ], []);

    const line = !records.lineApplies ? "Not used: partner logins never see records through the reporting line"
        : records.lineCount ? `Adds the records of ${countText(records.lineCount, "person", "people")} below them, at every level` : "Nobody is below them";
    return (
        <>
            <div className="grid min-w-0 gap-x-8 gap-y-2 lg:grid-cols-2">
                <DescriptionList items={[
                    { label: "Their role sees", value: <span title={records.from}><span className="font-medium">{records.value}</span> <span className="text-muted-foreground">· {records.from}</span></span> },
                    { label: "Team", value: records.level === "TEAM" ? (records.teamName ?? "No team, so only their own records") : records.teamName ?? "No team" },
                    { label: "Reporting line", value: line },
                    { label: "People in all", value: records.peopleCount === null ? "Everyone in the workspace" : `${countText(records.peopleCount, "person", "people")}, themselves included` },
                ]} />
                <DescriptionList items={records.counts.map((entry) => ({
                    label: `${entry.label.charAt(0).toUpperCase()}${entry.label.slice(1)} they can open`,
                    value: <span className="tabular-nums">{count(entry.visible)} of {count(entry.total)}</span>,
                }))} />
            </div>
            <p className="text-xs text-muted-foreground">
                The counts are what their own lists return now, so records shared with them or their team one by one are included. Activities, form entries and voice bot calls follow the lead or opportunity they belong to.
            </p>
            <DataTable
                columns={columns}
                data={shown?.people ?? []}
                getRowId={(person) => person.id}
                loading={people.loading && !shown}
                error={people.failed ? "We couldn't load the people." : null}
                onRetry={people.retry}
                manualPagination
                totalItems={shown?.total ?? 0}
                pageIndex={paging.pageIndex}
                pageSize={paging.pageSize}
                pageSizeOptions={[25, 50, 100]}
                onPaginationChange={setPaging}
                storageKey="access-check-people"
                fixedLayout
                exportName="People whose records they see"
                toolbarActions={<ListToolbar search={{ value: search, onChange: setSearch, placeholder: "Find a person", label: "Find a person" }} />}
                mobileCard={(person) => (
                    <span className="block space-y-0.5 text-sm">
                        <span className="block min-w-0 break-words font-medium">{person.name}{person.active ? "" : " (switched off)"}</span>
                        <span className="block break-words text-xs text-muted-foreground">{person.teamName ?? "No team"} · {person.why}</span>
                    </span>
                )}
                emptyState={term ? { title: "Nobody matches", description: "Try another name.", kind: "no-match" } : { title: "Only their own records" }}
            />
        </>
    );
}

// ------------------------------------------------------------------------------------ record types

/** The actions that are refused, grouped by the setting that refuses them. */
function refusals(row: TypeRow): string {
    const bySource = new Map<string, string[]>();
    for (const action of TEMPLATE_ACTIONS) {
        const cell = row.cells[action];
        if (cell && !cell.allowed) bySource.set(cell.from, [...(bySource.get(cell.from) ?? []), ACTION_WORDS[action]]);
    }
    return [...bySource].map(([from, actions]) => `${actions.join(", ")}: ${from}`).join(" · ");
}

export function TypesPanel({ rows }: { rows: AccessReview["types"] }) {
    return (
        <>
            <div className={BOX}>
                <Table exportName="Access check record types" data-phone-cards>
                    <TableHeader>
                        <TableRow>
                            <TableHead>Record type</TableHead>
                            {TEMPLATE_ACTIONS.map((action) => <TableHead key={action}>{ACTION_WORDS[action]}</TableHead>)}
                            <TableHead>What stops them</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {rows.map((row) => {
                            const stopped = refusals(row);
                            return (
                                <TableRow key={row.key}>
                                    {/* A type's own line (its key names the type) says which kind of record it is. */}
                                    <TableCell className="max-w-[18rem] truncate font-medium" title={row.key.includes(":") ? `${row.label} · ${row.group}` : row.label} data-export={row.key.includes(":") ? `${row.label} (${row.group})` : row.label}>
                                        {row.label}{row.key.includes(":") ? <span className="font-normal text-muted-foreground"> · {row.group}</span> : null}
                                    </TableCell>
                                    {TEMPLATE_ACTIONS.map((action) => {
                                        const cell = row.cells[action];
                                        return (
                                            <TableCell key={action} data-label={ACTION_WORDS[action]} title={cell ? cell.from : "The CRM has no such action for these records"}>
                                                {cell ? <StatusBadge tone={cell.allowed ? "success" : "neutral"} label={cell.allowed ? "Yes" : "No"} /> : <span className="text-muted-foreground">—</span>}
                                            </TableCell>
                                        );
                                    })}
                                    <TableCell data-label="What stops them" className="max-w-[30rem] truncate text-muted-foreground" title={stopped}>{stopped || "Nothing"}</TableCell>
                                </TableRow>
                            );
                        })}
                    </TableBody>
                </Table>
            </div>
            <p className="text-xs text-muted-foreground">
                An action needs both the role&apos;s module level and, where a permission template sets actions for that record type, a tick there. Which records they may act on is under Records they see.
            </p>
        </>
    );
}

// ------------------------------------------------------------------------------------------ fields

export function FieldsPanel({ groups, notes }: { groups: FieldGroup[]; notes: string[] }) {
    const rows = groups.flatMap((group) => group.fields.map((field) => ({ group, field })));
    if (!rows.length) return <EmptyState variant="inline" title="No field is hidden or read only for this person" description="Field rules are set in a permission template." />;
    return (
        <>
            <div className={BOX}>
                <Table exportName="Access check fields" data-phone-cards>
                    <TableHeader>
                        <TableRow><TableHead>Record type</TableHead><TableHead>Field</TableHead><TableHead>For this person</TableHead><TableHead>Decided by</TableHead></TableRow>
                    </TableHeader>
                    <TableBody>
                        {rows.map(({ group, field }) => (
                            <TableRow key={`${group.key}:${field.key}`}>
                                <TableCell className="max-w-[18rem] truncate text-muted-foreground" title={group.label}>{group.label}</TableCell>
                                <TableCell data-label="Field" className="font-medium">{field.label}</TableCell>
                                <TableCell data-label="For this person"><StatusBadge tone={field.access === "hidden" ? "neutral" : "warning"} label={FIELD_ACCESS_WORDS[field.access]} /></TableCell>
                                <TableCell data-label="Decided by" className="max-w-[26rem] truncate text-muted-foreground" title={field.from}>{field.from}</TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </div>
            {notes.map((note) => <p key={note} className="text-xs text-muted-foreground">{note}</p>)}
        </>
    );
}

// ----------------------------------------------------------------------------------------- account

export function AccountPanel({ lines, layers }: { lines: ReviewLine[]; layers: AccessReview["layers"] }) {
    return (
        <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <LinesPanel lines={lines} what="About the account" exportName="Access check account" />
            <section aria-labelledby="access-check-layers" className="min-w-0 space-y-2">
                <h2 id="access-check-layers" className="text-sm font-semibold">Settings applied, in this order</h2>
                <ol className={`${BOX} divide-y text-sm`}>
                    {layers.map((layer, index) => (
                        <li key={`${layer.label}-${index}`} className="flex min-w-0 items-baseline gap-2 px-3 py-1.5">
                            <span className="shrink-0 tabular-nums text-muted-foreground">{index + 1}.</span>
                            <span className="min-w-0 break-words"><span className="font-medium">{layer.label}</span> <span className="text-muted-foreground">· {layer.detail}</span></span>
                        </li>
                    ))}
                </ol>
                <p className="text-xs text-muted-foreground">Where two of them set the same thing, the later one wins.</p>
            </section>
        </div>
    );
}

// --------------------------------------------------------------------------------------------- why

type Question = { kind: "person" | "lead" | "opportunity"; id: string } | null;

export function WhyPanel({ personId, personName }: { personId: string; personName: string }) {
    const [question, setQuestion] = useState<Question>(null);
    // Another person was picked at the top: the old question was about someone else.
    const [asked, setAsked] = useState(personId);
    if (asked !== personId) { setAsked(personId); setQuestion(null); }
    const answer = useReviewFetch<WhyAnswer>(question ? `/admin/users/${encodeURIComponent(personId)}/access-review/why?${question.kind}=${encodeURIComponent(question.id)}` : null);
    const pick = (kind: NonNullable<Question>["kind"]) => (id: string | null) => setQuestion(id ? { kind, id } : null);
    const valueOf = (kind: NonNullable<Question>["kind"]) => (question?.kind === kind ? question.id : null);

    return (
        <>
            <p className="text-sm text-muted-foreground">Can {personName} see another person&apos;s records, or open one record? Choose one.</p>
            <div className="grid min-w-0 gap-3 sm:grid-cols-3">
                <div className="min-w-0 space-y-1"><Label htmlFor="why-person">Records owned by</Label><RecordPicker id="why-person" entity="user" value={valueOf("person")} onChange={pick("person")} placeholder="Choose a person" /></div>
                <div className="min-w-0 space-y-1"><Label htmlFor="why-lead">Or this lead</Label><RecordPicker id="why-lead" entity="lead" value={valueOf("lead")} onChange={pick("lead")} placeholder="Find a lead" /></div>
                <div className="min-w-0 space-y-1"><Label htmlFor="why-opportunity">Or this opportunity</Label><RecordPicker id="why-opportunity" entity="opportunity" value={valueOf("opportunity")} onChange={pick("opportunity")} placeholder="Find an opportunity" /></div>
            </div>
            {!question ? null : answer.failed ? (
                answer.missing
                    ? <EmptyState variant="inline" title="That no longer exists in this workspace" />
                    : <ErrorState variant="inline" description="The question couldn't be answered." onRetry={answer.retry} />
            ) : !answer.data ? (
                <div role="status"><span className="sr-only">Loading</span><Skeleton className="h-24 w-full rounded-xl" /></div>
            ) : <WhyResult answer={answer.data} />}
        </>
    );
}

function WhyResult({ answer }: { answer: WhyAnswer }) {
    const tone: StatusTone = answer.answer === "yes" ? "success" : answer.answer === "partly" ? "warning" : "neutral";
    return (
        <section aria-live="polite" className={`${BOX} space-y-2 p-4`}>
            <h2 className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-semibold">
                <StatusBadge tone={tone} label={answer.answer === "yes" ? "Yes" : answer.answer === "partly" ? "Partly" : "No"} />
                <span className="min-w-0 break-words">{answer.headline.replace(/^(Yes|No|Partly)\.\s*/, "")}</span>
            </h2>
            <ul className="list-disc space-y-1 pl-5 text-sm">
                {answer.reasons.map((reason) => <li key={reason} className="break-words">{reason}</li>)}
            </ul>
            {answer.counts.length ? (
                <DescriptionList columns={2} items={answer.counts.map((entry) => ({
                    label: `${entry.label.charAt(0).toUpperCase()}${entry.label.slice(1)} they can open`,
                    value: <span className="tabular-nums">{count(entry.visible)} of {count(entry.total)}</span>,
                }))} />
            ) : null}
            {answer.can.length ? (
                <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                    <span className="text-muted-foreground">With this record they can:</span>
                    {answer.can.map((line) => (
                        <span key={line.key} className="flex items-center gap-1.5" title={line.from}>{line.label}<StatusBadge tone={line.tone === "ok" ? "success" : "neutral"} label={line.value} /></span>
                    ))}
                </div>
            ) : null}
        </section>
    );
}
