"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { ConversationMessage } from "@/components/conversation/message";
import { TableSkeleton } from "@/components/common/skeletons";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { LoadFailed, requestKey, useAnswer } from "../payments/shared";
import { saidBy } from "../portal-api";
import { conversationPath, submissionsApi, type ConversationAnswer } from "./submissions-api";

/** One person's questions and the answers, with the box to answer in. */
export function ConversationBox({ accountId, submissionId, onAnswered, onDirty }: { accountId: string; submissionId: string | null; onAnswered?: () => unknown; onDirty?: (dirty: boolean) => void }) {
    const answer = useAnswer<ConversationAnswer>(conversationPath(accountId, submissionId)), [text, setText] = useState(""), [busy, setBusy] = useState(false), key = useRef<string | null>(null), end = useRef<HTMLLIElement>(null), data = answer.data, count = data?.messages.length ?? 0;
    useEffect(() => { if (count) end.current?.scrollIntoView({ block: "nearest" }); }, [count]);
    const change = (value: string) => { setText(value); onDirty?.(!!value.trim()); };
    const send = async () => {
        if (busy || !text.trim()) return;
        setBusy(true);
        try {
            // The same key for a second try, so an answer that did arrive isn't sent twice.
            await submissionsApi.answer({ accountId, submissionId, body: text.trim(), requestKey: (key.current ??= requestKey()) });
            key.current = null; change(""); toast.success("Answer sent"); await answer.load(); void onAnswered?.();
        } catch (error) { toast.error(saidBy(error)); } finally { setBusy(false); }
    };
    if (answer.error) return <LoadFailed answer={answer} />;
    if (!data) return <TableSkeleton rows={3} columns={2} hasToolbar={false} />;
    return (
        <div className="space-y-3">
            {count ? (
                <ol className="max-h-[45dvh] min-h-24 overflow-y-auto pr-1" aria-label="Questions and answers">
                    {data.messages.map((message, index) => (
                        <ConversationMessage key={message.id} name={message.authorName || (message.from === "PERSON" ? "The person" : "Your team")} tone={message.from === "PERSON" ? "theirs" : "mine"} together={index > 0 && data.messages[index - 1].from === message.from && data.messages[index - 1].authorName === message.authorName}
                            time={<span title={formatWorkspaceDateTime(message.createdAt)}>{formatWorkspaceRelativeTime(message.createdAt)}</span>} hint={formatWorkspaceDateTime(message.createdAt)}><p className="whitespace-pre-line [overflow-wrap:anywhere]">{message.body}</p></ConversationMessage>
                    ))}
                    <li ref={end} aria-hidden />
                </ol>
            ) : <p className="py-3 text-sm text-muted-foreground">Nothing was asked yet. What you write here also goes to the person.</p>}
            <div className="space-y-2">
                <Textarea value={text} rows={3} maxLength={5000} aria-label="Your answer" placeholder="Write an answer" onChange={(event) => change(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); } }} />
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-muted-foreground">The person sees it on the portal and gets a message that there is an answer.{data.caseId ? <> It also goes into <Link href={`/dashboard/cases/${data.caseId}`} className="text-primary hover:underline">the case</Link>.</> : null}</p>
                    <Button size="sm" isLoading={busy} disabled={busy || !text.trim()} onClick={() => void send()}>Send answer</Button>
                </div>
            </div>
        </div>
    );
}
