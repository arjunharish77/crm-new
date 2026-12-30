"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Lock, Paperclip, Sparkles } from "lucide-react";
import { CaseEmailAnswer } from "@/components/cases/case-email-answer";
import { ConversationDay, ConversationEvent, ConversationMessage } from "@/components/conversation/message";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Segmented } from "@/components/ui/segmented";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { COMMENT_DELIVERY_LABELS, type CommentDelivery } from "@/lib/case-comment-delivery";
import { caseLines, type CaseAssignment, type CaseComment } from "@/lib/case-conversation";
import { formatWorkspaceDate, formatWorkspaceDateParts, formatWorkspaceDateTime, formatWorkspaceTime, isWorkspaceToday } from "@/lib/date-format";
import { cn } from "@/lib/utils";

// The middle of a case: the question, the comments and who it was assigned to in order of time, and the box to write in.

const LINES_AT_FIRST = 20;
const NONE: never[] = [];

export function CaseConversation({ record, meId, authorName }: {
    record: { description?: string | null; createdAt: string; requesterName?: string | null; comments?: CaseComment[]; assignmentLog?: CaseAssignment[] };
    meId: string;
    authorName: (id: string | null) => string;
}) {
    const comments = record.comments ?? NONE, assignments = record.assignmentLog ?? NONE;
    const lines = useMemo(() => caseLines(comments, assignments), [comments, assignments]);
    const [most, setMost] = useState(LINES_AT_FIRST);
    const shown = lines.slice(-most);
    // It opens on the newest and stays there as comments are added; after "older" it stays where the reader was.
    const scroller = useRef<HTMLDivElement>(null);
    const keepFromBottom = useRef<number | null>(null);
    const atEnd = useRef(true);
    useLayoutEffect(() => {
        const box = scroller.current;
        if (!box) return;
        if (keepFromBottom.current !== null) { box.scrollTop = box.scrollHeight - keepFromBottom.current; keepFromBottom.current = null; }
        else if (atEnd.current) box.scrollTop = box.scrollHeight;
    }, [lines, most]);
    // The writing box below grows with what is written in it.
    useEffect(() => {
        const box = scroller.current;
        if (!box || typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(() => { if (atEnd.current) box.scrollTop = box.scrollHeight; });
        observer.observe(box);
        return () => observer.disconnect();
    }, []);
    const older = () => {
        const box = scroller.current;
        if (box) keepFromBottom.current = box.scrollHeight - box.scrollTop;
        setMost((current) => current + LINES_AT_FIRST);
    };
    const requester = record.requesterName || "The requester";
    return (
        <div
            ref={scroller} tabIndex={0} aria-label="Conversation" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 @3xl:px-4"
            onScroll={(event) => { const box = event.currentTarget; atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 60; }}
        >
            {record.description ? (
                <section aria-label="Description" className="rounded-xl border bg-background px-3 py-2.5">
                    <h2 className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm font-semibold">Description<time dateTime={record.createdAt} className="text-xs font-normal text-muted-foreground">{formatWorkspaceDateTime(record.createdAt)}</time></h2>
                    <p className="mt-0.5 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{record.description}</p>
                </section>
            ) : null}
            {lines.length > shown.length ? <div className="pt-2 text-center"><Button size="sm" variant="ghost" onClick={older}>Show older comments</Button></div> : null}
            <ol aria-label="Comments" className="pt-3">
                {shown.map((line, index) => {
                    const previous = shown[index - 1];
                    const newDay = !previous || formatWorkspaceDate(previous.at) !== formatWorkspaceDate(line.at);
                    return [
                        newDay ? <ConversationDay key={`${line.id}-day`}>{isWorkspaceToday(line.at) ? "Today" : formatWorkspaceDateParts(line.at, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}</ConversationDay> : null,
                        line.kind === "assigned" ? (
                            <ConversationEvent key={line.id}>
                                Assigned to <span className="font-medium text-foreground">{authorName(line.assignment.assignedToId)}</span>{line.assignment.reason ? `: ${line.assignment.reason}` : ""} · <time dateTime={line.at} title={formatWorkspaceDateTime(line.at)}>{formatWorkspaceTime(line.at)}</time>
                            </ConversationEvent>
                        ) : <Comment key={line.id} comment={line.comment} mine={!!meId && line.comment.authorId === meId} name={line.comment.delivery === "RECEIVED" ? requester : authorName(line.comment.authorId)} />,
                    ];
                })}
            </ol>
            {comments.length ? null : <p className="py-6 text-center text-sm text-muted-foreground">No comments yet. Write the first one below.</p>}
        </div>
    );
}

function Comment({ comment, mine, name }: { comment: CaseComment; mine: boolean; name: string }) {
    const sent = !comment.isInternal && comment.delivery && comment.delivery !== "RECEIVED" ? COMMENT_DELIVERY_LABELS[comment.delivery as CommentDelivery] : null;
    return (
        <ConversationMessage
            name={name} mine={mine} tone={comment.isInternal ? "note" : mine ? "mine" : "theirs"} noteLabel={comment.isInternal ? "Internal note" : undefined}
            hint={formatWorkspaceDateTime(comment.createdAt)} time={<time dateTime={comment.createdAt}>{formatWorkspaceTime(comment.createdAt)}</time>}
            extra={sent ? <span>· {sent}</span> : null}
        >
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{comment.body}</p>
        </ConversationMessage>
    );
}

export function CaseComposer({ record, body, onBody, internal, onInternal, saving, onSave, onEmailed, macros, applying, onMacro, uploading, onFile }: {
    record: { id: string; caseNumber: number; subject: string; openLeadId?: string | null; requesterEmail?: string | null; requesterName?: string | null; firstRespondedAt?: string | null; portalName?: string | null };
    body: string;
    onBody: (body: string) => void;
    internal: boolean;
    onInternal: (internal: boolean) => void;
    saving: boolean;
    onSave: () => void;
    onEmailed: () => void;
    macros: Array<{ id: string; name: string }>;
    applying: boolean;
    onMacro: (id: string) => void;
    uploading: boolean;
    onFile: () => void;
}) {
    const [macroId, setMacroId] = useState("");
    const onPortal = !internal && !!record.portalName, canEmail = !internal && !onPortal && !!record.openLeadId;
    return (
        <div className={cn("space-y-1.5 border-t p-2", internal && "bg-status-warning/25")}>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <Segmented<"NOTE" | "ANSWER"> label="What to write" className="h-7 max-md:h-9" value={internal ? "NOTE" : "ANSWER"} onChange={(kind) => onInternal(kind === "NOTE")} options={[{ value: "NOTE", label: "Internal note", icon: <Lock aria-hidden /> }, { value: "ANSWER", label: "Answer" }]} />
                <p id="case-comment-help" role="status" className={cn("min-w-0 flex-1 basis-60 text-xs", internal ? "text-status-warning-foreground" : "text-muted-foreground")}>
                    {internal ? "Only your colleagues see this." : <>
                        {record.portalName ? `The person reads this on the portal "${record.portalName}".` : record.openLeadId ? "“Email this answer” sends it to the lead and keeps it here. “Save without sending” only saves it." : "This is saved on the case, not sent to the requester."}
                        {record.firstRespondedAt || record.portalName ? "" : " A saved answer counts as the first reply, because you may have answered by phone."}
                    </>}
                </p>
            </div>
            <div className="min-w-0 rounded-lg border bg-card focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/30">
                <textarea
                    id="case-comment" aria-label="Comment" aria-describedby="case-comment-help" rows={2} value={body} onChange={(event) => onBody(event.target.value)}
                    placeholder={internal ? "Write a note for your colleagues" : "Write the answer for the requester"}
                    className="field-sizing-content block max-h-48 min-h-14 w-full resize-none bg-transparent px-3 py-2 text-base outline-none placeholder:text-muted-foreground md:text-sm"
                />
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-t px-1.5 py-1">
                    <IconButton label="Add a file to the case" disabled={uploading} onClick={onFile}><Paperclip className="size-4" /></IconButton>
                    {macros.length ? (
                        <div className="flex min-w-0 items-center gap-1">
                            <Select value={macroId} onValueChange={setMacroId}>
                                <SelectTrigger size="sm" aria-label="Macro" className="w-44 max-w-full"><SelectValue placeholder="Apply a macro…" /></SelectTrigger>
                                <SelectContent>{macros.map((macro) => <SelectItem key={macro.id} value={macro.id}>{macro.name}</SelectItem>)}</SelectContent>
                            </Select>
                            {macroId ? <Button variant="outline" size="sm" isLoading={applying} onClick={() => onMacro(macroId)}><Sparkles aria-hidden />Apply</Button> : null}
                        </div>
                    ) : null}
                    <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
                        {/* Next to "Email this answer" it is the second choice, so nobody takes saving for sending. */}
                        <Button size="sm" variant={canEmail ? "outline" : "default"} onClick={onSave} disabled={saving || !body.trim()}>{saving ? "Saving…" : internal ? "Save note" : onPortal ? "Answer on the portal" : "Save without sending"}</Button>
                        {canEmail && record.openLeadId ? <CaseEmailAnswer record={{ ...record, openLeadId: record.openLeadId }} text={body} onSent={onEmailed} /> : null}
                    </div>
                </div>
            </div>
        </div>
    );
}
