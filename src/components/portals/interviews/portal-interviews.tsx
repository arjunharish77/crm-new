"use client";

import { useState, type ReactNode } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useUrlState } from "@/hooks/use-url-state";
import { LoadFailed, ServerPager, useAnswer } from "../payments/shared";
import { SubmissionWindow } from "../submissions/submission-window";
import { InterviewWindow } from "./interview-window";
import { Interviewers } from "./interviewers";
import { INTERVIEW_STATES, interviewsPath, type InterviewsAnswer, type InterviewWhen, type StaffInterview } from "./interviews-api";

const FILTERS: Array<{ value: InterviewWhen; label: string }> = [{ value: "AHEAD", label: "Ahead" }, { value: "OPEN", label: "To close" }, { value: "DONE", label: "Held" }, { value: "MISSED", label: "Missed" }, { value: "CANCELLED", label: "Cancelled" }, { value: "ALL", label: "All" }];
const NOTHING: Record<InterviewWhen, string> = { AHEAD: "No interviews ahead", OPEN: "Nothing to close", DONE: "None held yet", MISSED: "None missed", CANCELLED: "None cancelled", ALL: "No interviews yet" };

/** The interviews of one portal with who holds them and when, or those of all portals. */
export function PortalInterviews({ portalId = null }: { portalId?: string | null }) {
    const [view, setView] = useUrlState<"list" | "times">("show", "list", { allowed: ["list", "times"] }), [test, setTest] = useState(false), times = !!portalId && view === "times";
    const views = portalId ? <Segmented label="What to show" value={view} onChange={setView} options={[{ value: "list", label: "Interviews" }, { value: "times", label: "Interviewers and times" }]} /> : null;
    if (times) return <div className="min-w-0 space-y-3"><div className="flex justify-end">{views}</div><Interviewers portalId={portalId} /></div>;
    return <div className="min-w-0 space-y-3"><List key={String(test)} portalId={portalId} test={test} beside={<>{views}<Segmented label="Which address" value={test ? "test" : "real"} onChange={(value) => setTest(value === "test")} options={[{ value: "real", label: "Real" }, { value: "test", label: "Test" }]} /></>} /></div>;
}

const EVERYBODY = "all";
function List({ portalId, test, beside }: { portalId: string | null; test: boolean; beside: ReactNode }) {
    const [when, setWhen] = useUrlState<InterviewWhen>("when", "AHEAD", { allowed: FILTERS.map((entry) => entry.value) }), [who, setWho] = useState(EVERYBODY), [page, setPage] = useState(1), [open, setOpen] = useState<StaffInterview | null>(null), [submission, setSubmission] = useState<string | null>(null);
    const answer = useAnswer<InterviewsAnswer>(interviewsPath({ portalId, test: test ? "1" : null, when: when === "AHEAD" ? null : when, interviewerId: who === EVERYBODY ? null : who, page: page > 1 ? String(page) : null })), data = answer.data;
    return (
        <>
            <ListToolbar quickFilters={FILTERS.map(({ value, label }) => ({ value, label, count: data?.counts[value] }))} quickFilter={when} onQuickFilterChange={(value) => { setWhen(value); setPage(1); }}
                actions={<>{beside}{data && (data.interviewers.length > 1 || who !== EVERYBODY) ? <Select value={who} onValueChange={(value) => { setWho(value); setPage(1); }}><SelectTrigger className="w-44" aria-label="Interviewer"><SelectValue /></SelectTrigger><SelectContent><SelectItem value={EVERYBODY}>Every interviewer</SelectItem>{data.interviewers.map((person) => <SelectItem key={person.id} value={person.id}>{person.name}</SelectItem>)}</SelectContent></Select> : null}</>} />
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={6} columns={5} hasToolbar={false} /> : (
                <div className="overflow-hidden rounded-lg border bg-card" aria-busy={answer.loading}>
                    {data.interviews.length ? (
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead>Person</TableHead><TableHead>When</TableHead><TableHead>Interviewer</TableHead><TableHead>State</TableHead><TableHead>Link</TableHead></TableRow></TableHeader>
                            <TableBody autoPage={false}>{data.interviews.map((row) => <Row key={row.id} row={row} withPortal={!portalId} onOpen={() => setOpen(row)} />)}</TableBody>
                        </Table>
                    ) : <EmptyState variant="inline" kind={when === "AHEAD" && who === EVERYBODY ? "empty" : "no-match"} title={NOTHING[when]} description={when === "AHEAD" ? "A booked time shows here." : when === "OPEN" ? "Interviews whose time is over wait here until somebody says whether they were held." : undefined} />}
                    <ServerPager label="Interviews" total={data.total} page={data.page} pageSize={data.pageSize} onPage={setPage} />
                </div>
            )}
            {open ? <InterviewWindow interview={open} onClose={() => setOpen(null)} onChanged={answer.load} onOpenSubmission={() => { setSubmission(open.submissionId); setOpen(null); }} /> : null}
            {submission ? <SubmissionWindow id={submission} onClose={() => setSubmission(null)} onChanged={answer.load} /> : null}
        </>
    );
}
function Row({ row, withPortal, onOpen }: { row: StaffInterview; withPortal: boolean; onOpen: () => void }) {
    const state = INTERVIEW_STATES[row.status], about = `No. ${row.number}${row.about ? `, ${row.about}` : ""}${withPortal ? `, ${row.portalName}` : ""}`;
    return (
        <TableRow>
            <TableCell><span className="block min-w-0 max-w-72"><Button variant="link" className="h-auto min-w-0 max-w-full justify-start p-0 text-left max-md:h-auto max-md:px-0" onClick={onOpen}><span className="truncate">{row.person.name || `No. ${row.number}`}</span></Button><span className="block truncate text-xs text-muted-foreground" title={about}>{about}</span></span></TableCell>
            <TableCell className="whitespace-nowrap">{row.when.replace(" (India time)", "")}</TableCell>
            <TableCell><span className="block max-w-40 truncate">{row.interviewer.name}</span></TableCell>
            <TableCell><StatusBadge tone={state.tone}>{state.label}</StatusBadge></TableCell>
            <TableCell>{row.meetingUrl && row.status === "BOOKED" ? <a className="text-primary hover:underline" href={row.meetingUrl} target="_blank" rel="noopener noreferrer">Join</a> : row.status === "BOOKED" ? <span className="text-status-warning-foreground">None yet</span> : "—"}</TableCell>
        </TableRow>
    );
}
