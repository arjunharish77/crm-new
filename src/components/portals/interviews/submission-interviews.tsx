"use client";

import { useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { LoadFailed, useAnswer } from "../payments/shared";
import { InterviewWindow, TimeWindow } from "./interview-window";
import { INTERVIEW_STATES, interviewsPath, type InterviewsAnswer, type StaffInterview } from "./interviews-api";

/** The interviews of one submission, in its window. */
export function SubmissionInterviews({ submissionId, canBook, onChanged }: { submissionId: string; canBook: boolean; onChanged?: () => unknown }) {
    const answer = useAnswer<InterviewsAnswer>(interviewsPath({ submissionId, when: "ALL" })), rows = answer.data?.interviews;
    const [open, setOpen] = useState<StaffInterview | null>(null), [booking, setBooking] = useState(false), changed = async () => { await answer.load(); await onChanged?.(); };
    if (answer.error && !rows) return <LoadFailed answer={answer} />;
    if (!rows) return <TableSkeleton rows={2} columns={3} hasToolbar={false} />;
    const book = canBook && !rows.some((row) => row.status === "BOOKED") ? <Button size="sm" variant="outline" onClick={() => setBooking(true)}>Book an interview</Button> : null;
    return (
        <div className="space-y-2">
            {rows.length ? <>
                <ul className="divide-y rounded-lg border px-3">{rows.map((row) => <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5"><div className="min-w-0 flex-1 basis-48"><p className="text-sm">{row.when}</p><p className="text-xs text-muted-foreground">With {row.interviewer.name}</p></div><StatusBadge tone={INTERVIEW_STATES[row.status].tone}>{INTERVIEW_STATES[row.status].label}</StatusBadge><Button size="xs" variant="ghost" onClick={() => setOpen(row)}>Open</Button></li>)}</ul>
                {book}
            </> : <EmptyState variant="inline" title="No interview yet" description={canBook ? "The person can choose a time once their stage allows it, or you book one for them." : undefined} action={book} />}
            {open ? <InterviewWindow interview={open} onClose={() => setOpen(null)} onChanged={changed} /> : null}
            {booking ? <TimeWindow submissionId={submissionId} now={null} onClose={() => setBooking(false)} onSaved={changed} /> : null}
        </div>
    );
}
