"use client";

import { useState, type ReactNode } from "react";
import { AlertTriangle, ChevronDown, MessageCircleQuestion, Paperclip } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Segmented } from "@/components/ui/segmented";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useUrlState } from "@/hooks/use-url-state";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { tableExportRequest } from "@/lib/table-export-keys";
import { LoadFailed, ServerPager, useAnswer } from "../payments/shared";
import { ConversationBox } from "./conversation-box";
import { FillForWindow, LeadLinkWindow } from "./for-a-person";
import { SubmissionWindow } from "./submission-window";
import { conversationsPath, submissionsPath, type ConversationRow, type ListState, type SubmissionListRow, type SubmissionsAnswer } from "./submissions-api";
import { STATUS_WORDS } from "./words";

const STATES: Array<{ value: ListState; label: string; always?: boolean }> = [
    { value: "ALL", label: "All", always: true }, { value: "SUBMITTED", label: "Sent in", always: true }, { value: "IN_PROGRESS", label: "Being filled in", always: true }, { value: "FILES", label: "Files to look at", always: true }, { value: "QUESTIONS", label: "Questions to answer", always: true },
    { value: "REOPENED", label: "Opened again" }, { value: "WAITING_CONFIRM", label: "Waits for the person" }, { value: "WAITING_PAYMENT", label: "Waits for a payment" }, { value: "TROUBLE", label: "Not in the CRM" }, { value: "WITHDRAWN", label: "Withdrawn" }, { value: "CLOSED", label: "Closed" },
];

/** What people sent in on one portal, or on all of them, and their questions. */
export function PortalSubmissions({ portalId = null }: { portalId?: string | null }) {
    const [view, setView] = useUrlState<"list" | "questions">("show", "list", { allowed: ["list", "questions"] }), [test, setTest] = useState(false);
    const beside = (
        <>
            <Segmented label="What to show" value={view} onChange={setView} options={[{ value: "list", label: "Submissions" }, { value: "questions", label: "Questions" }]} />
            <Segmented label="Which address" value={test ? "test" : "real"} onChange={(value) => setTest(value === "test")} options={[{ value: "real", label: "Real" }, { value: "test", label: "Test" }]} />
        </>
    );
    return <div className="min-w-0 space-y-3">{view === "list" ? <List key={String(test)} portalId={portalId} test={test} beside={beside} /> : <Questions key={String(test)} portalId={portalId} test={test} beside={beside} />}</div>;
}
type PartProps = { portalId: string | null; test: boolean; beside: ReactNode };

const Mark = ({ count, label, children }: { count: number; label: string; children: ReactNode }) => (count ? <span className="inline-flex items-center gap-0.5 text-xs tabular-nums text-status-info-foreground" title={`${count} ${label}`}>{children}{count}<span className="sr-only"> {label}</span></span> : null);
function List({ portalId, test, beside }: PartProps) {
    const [state, setState] = useUrlState<ListState>("state", "ALL", { allowed: STATES.map((entry) => entry.value) }), [search, setSearch] = useState(""), [page, setPage] = useState(1), [open, setOpen] = useUrlState<string>("submission", "");
    const params = { portalId, test: test ? "1" : null, state: state === "ALL" ? null : state, q: search }, answer = useAnswer<SubmissionsAnswer>(submissionsPath({ ...params, page: page > 1 ? String(page) : null })), data = answer.data, narrowed = !!search || state !== "ALL";
    const filters = STATES.filter((entry) => entry.always || entry.value === state || data?.counts[entry.value]).map(({ value, label }) => ({ value, label, count: data?.counts[value] }));
    return (
        <>
            <ListToolbar search={{ value: search, onChange: (value) => { setSearch(value); setPage(1); }, placeholder: "Name, number or title", label: "Search submissions" }} quickFilters={filters} quickFilter={state} onQuickFilterChange={(value) => { setState(value); setPage(1); }}
                actions={<>{beside}{portalId && !test && data ? <ForSomebody portalId={portalId} can={data.can} onStarted={answer.load} /> : null}<QueueExportButton moduleName="REPORTS" filters={tableExportRequest("PORTAL_SUBMISSIONS", params)} totalItems={data?.total} /></>} />
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={6} columns={5} hasToolbar={false} /> : (
                <div className="overflow-hidden rounded-lg border bg-card" aria-busy={answer.loading}>
                    {data.submissions.length ? (
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead>Person</TableHead><TableHead>About</TableHead><TableHead>State</TableHead><TableHead>To do</TableHead><TableHead>Lead owner</TableHead><TableHead>Last change</TableHead></TableRow></TableHeader>
                            <TableBody autoPage={false}>{data.submissions.map((row) => <Row key={row.id} row={row} withPortal={!portalId} onOpen={() => setOpen(row.id)} />)}</TableBody>
                        </Table>
                    ) : <EmptyState variant="inline" kind={narrowed ? "no-match" : "empty"} title={narrowed ? "Nothing matches" : test ? "Nothing from the test address yet" : "Nothing sent in yet"} description={narrowed ? undefined : "It shows here from the moment somebody starts."} />}
                    <ServerPager label="Submissions" total={data.total} page={data.page} pageSize={data.pageSize} onPage={setPage} />
                </div>
            )}
            {open ? <SubmissionWindow id={open} onClose={() => setOpen("")} onChanged={answer.load} /> : null}
        </>
    );
}
/** What staff can begin for a person who isn't in the list yet. */
function ForSomebody({ portalId, can, onStarted }: { portalId: string; can: SubmissionsAnswer["can"]; onStarted: () => void }) {
    const [open, setOpen] = useState<"fill" | "link" | null>(null), close = () => setOpen(null);
    if (!can.fill && !can.signInLink) return null;
    return (
        <>
            {can.fill && can.signInLink ? (
                <DropdownMenu>
                    <DropdownMenuTrigger asChild><Button size="sm" variant="outline">For a person<ChevronDown className="size-4" aria-hidden /></Button></DropdownMenuTrigger>
                    <DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => setOpen("fill")}>Fill in for somebody</DropdownMenuItem><DropdownMenuItem onSelect={() => setOpen("link")}>Sign-in link for a lead</DropdownMenuItem></DropdownMenuContent>
                </DropdownMenu>
            ) : <Button size="sm" variant="outline" onClick={() => setOpen(can.fill ? "fill" : "link")}>{can.fill ? "Fill in for somebody" : "Sign-in link for a lead"}</Button>}
            {open === "fill" ? <FillForWindow portalId={portalId} onClose={close} onStarted={onStarted} /> : null}
            {open === "link" ? <LeadLinkWindow portalId={portalId} onClose={close} /> : null}
        </>
    );
}
function Row({ row, withPortal, onOpen }: { row: SubmissionListRow; withPortal: boolean; onOpen: () => void }) {
    const state = STATUS_WORDS[row.status], contact = row.person.email ?? row.person.phone ?? "", about = `No. ${row.number}${withPortal ? `, ${row.portalName}` : ""}${row.partnerName ? `, by ${row.partnerName}` : ""}`;
    return (
        <TableRow>
            <TableCell><span className="block min-w-0 max-w-64"><Button variant="link" className="h-auto min-w-0 max-w-full justify-start p-0 text-left max-md:h-auto max-md:px-0" onClick={onOpen}><span className="truncate">{row.person.name || `No. ${row.number}`}</span></Button><span className="block truncate text-xs text-muted-foreground" title={contact}>{contact}</span></span></TableCell>
            <TableCell><span className="block min-w-0 max-w-72"><span className="block truncate" title={row.title}>{row.title || row.formName}</span><span className="block truncate text-xs text-muted-foreground" title={about}>{about}</span></span></TableCell>
            <TableCell><span className="flex flex-wrap items-center gap-1.5"><StatusBadge tone={state.tone}>{state.label}{row.status === "IN_PROGRESS" ? `, ${row.progress}%` : ""}</StatusBadge>{row.stage && row.status !== "IN_PROGRESS" ? <span className="text-xs text-muted-foreground">{row.stage}</span> : null}</span></TableCell>
            <TableCell><span className="flex items-center gap-2"><Mark count={row.newFiles} label="files to look at"><Paperclip className="size-3.5" aria-hidden /></Mark><Mark count={row.questions} label="questions to answer"><MessageCircleQuestion className="size-3.5" aria-hidden /></Mark>{row.hasTrouble ? <span title="The record in the CRM couldn't be made" className="text-destructive"><AlertTriangle className="size-4" aria-hidden /><span className="sr-only">The record in the CRM couldn&apos;t be made</span></span> : null}{!row.newFiles && !row.questions && !row.hasTrouble ? "—" : null}</span></TableCell>
            <TableCell><span className="block max-w-40 truncate">{row.ownerName ?? "—"}</span></TableCell>
            <TableCell className="whitespace-nowrap"><span title={formatWorkspaceDateTime(row.updatedAt)}>{formatWorkspaceRelativeTime(row.updatedAt)}</span></TableCell>
        </TableRow>
    );
}

function Questions({ portalId, test, beside }: PartProps) {
    const answer = useAnswer<{ conversations: ConversationRow[] }>(conversationsPath({ portalId, test: test ? "1" : null })), [search, setSearch] = useState(""), [open, setOpen] = useState<ConversationRow | null>(null), [writing, setWriting] = useState(false);
    const wanted = search.trim().toLowerCase(), rows = answer.data?.conversations.filter((row) => !wanted || [row.person.name, row.title, row.number ? String(row.number) : "", row.body].some((part) => part?.toLowerCase().includes(wanted)));
    return (
        <>
            <ListToolbar search={{ value: search, onChange: setSearch, placeholder: "Name, number or words", label: "Search questions" }} actions={beside} />
            {answer.error ? <LoadFailed answer={answer} /> : !rows ? <TableSkeleton rows={6} columns={4} hasToolbar={false} /> : (
                <div className="overflow-hidden rounded-lg border bg-card" aria-busy={answer.loading}>
                    {rows.length ? (
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead>Person</TableHead><TableHead>Last message</TableHead><TableHead>State</TableHead><TableHead>When</TableHead></TableRow></TableHeader>
                            <TableBody>{rows.map((row) => (
                                <TableRow key={`${row.accountId}:${row.submissionId ?? ""}`}>
                                    <TableCell><span className="block min-w-0 max-w-64"><Button variant="link" className="h-auto min-w-0 max-w-full justify-start p-0 text-left max-md:h-auto max-md:px-0" onClick={() => setOpen(row)}><span className="truncate">{row.person.name || "Name hidden"}</span></Button><span className="block truncate text-xs text-muted-foreground">{row.number ? `No. ${row.number}, ${row.title}` : "General question"}{portalId ? "" : `, ${row.portalName}`}</span></span></TableCell>
                                    <TableCell><span className="line-clamp-2 max-w-md">{row.from === "STAFF" ? <span className="text-muted-foreground">Answer: </span> : null}{row.body}</span></TableCell>
                                    <TableCell>{row.unread ? <StatusBadge tone="info">To answer</StatusBadge> : <StatusBadge tone="neutral">Answered</StatusBadge>}</TableCell>
                                    <TableCell className="whitespace-nowrap"><span title={formatWorkspaceDateTime(row.createdAt)}>{formatWorkspaceRelativeTime(row.createdAt)}</span></TableCell>
                                </TableRow>
                            ))}</TableBody>
                        </Table>
                    ) : <EmptyState variant="inline" kind={wanted ? "no-match" : "empty"} title={wanted ? "Nothing matches" : "No questions yet"} description={wanted ? undefined : "What people ask on the portal shows here to answer."} />}
                </div>
            )}
            {open ? (
                <StandardDialog open onClose={() => { setOpen(null); setWriting(false); }} title={open.person.name || "Question"} subtitle={open.number ? `No. ${open.number}, ${open.title}` : open.portalName} maxWidth="sm" actions={<Button variant="outline" onClick={() => { setOpen(null); setWriting(false); }}>Close</Button>}>
                    <UnsavedGuard dirty={writing} pending={false} />
                    <ConversationBox accountId={open.accountId} submissionId={open.submissionId} onAnswered={answer.load} onDirty={setWriting} />
                </StandardDialog>
            ) : null}
        </>
    );
}
