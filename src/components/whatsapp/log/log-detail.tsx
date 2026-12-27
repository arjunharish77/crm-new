"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { MessageCircle } from "lucide-react";
import { ErrorState } from "@/components/common/error-state";
import { DescriptionList } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { WhatsAppMessageDialog } from "@/components/record-feed/whatsapp-message";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { chatRecordHref, type ChatMessage } from "@/lib/whatsapp/chat-types";
import { inboxChatHref } from "@/lib/whatsapp/inbox";
import { DIRECTIONS, STATUS_GROUPS, type LogDetail } from "@/lib/whatsapp/reports";

// One message opened from the WhatsApp log: the time of each step, why it wasn't delivered in the words
// the chat uses, Meta's billing category when Meta sent one, and "View message" as on a lead's Activity tab.

type Entry = LogDetail & { message: ChatMessage };
const LINK = "rounded-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function LogDetailDialog({ id, onClose, onOnlyLead }: { id: string; onClose: () => void; onOnlyLead: (leadId: string) => void }) {
    const [entry, setEntry] = useState<Entry | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [viewing, setViewing] = useState(false);
    useEffect(() => {
        const controller = new AbortController();
        setProblem(null);
        apiFetch<Entry>(`/communications/whatsapp/log/${encodeURIComponent(id)}`, { signal: controller.signal })
            .then((answer) => { if (!controller.signal.aborted) setEntry(answer); })
            .catch((error) => { if (!controller.signal.aborted) setProblem(error?.message || "Try again in a moment."); });
        return () => controller.abort();
    }, [id, attempt]);

    const shown = entry?.id === id ? entry : null;
    const who = shown?.who;
    const record = who ? chatRecordHref(who) : null;
    return (
        <>
            <StandardDialog
                open
                onClose={onClose}
                title={shown ? (shown.direction === "IN" ? "Message received" : "Message sent") : "WhatsApp message"}
                subtitle={shown ? `${who?.name} · ${formatWorkspaceDateTime(shown.at)}` : undefined}
                icon={<MessageCircle className="size-4" />}
                maxWidth="sm"
                actions={<>
                    {shown ? <Button variant="outline" onClick={() => setViewing(true)}><MessageCircle className="size-4" />View message</Button> : null}
                    <Button variant="outline" onClick={onClose}>Close</Button>
                </>}
            >
                {problem ? <ErrorState variant="inline" title="This message couldn't be loaded" description={problem} onRetry={() => setAttempt((value) => value + 1)} />
                    : !shown ? <div role="status" className="space-y-2"><span className="sr-only">Loading the message</span><Skeleton className="h-5 w-48" /><Skeleton className="h-40 w-full" /></div>
                    : (
                        <DescriptionList items={[
                            { label: "Status", value: <Badge tone={STATUS_GROUPS[shown.status].tone}>{shown.statusText}</Badge> },
                            ...(shown.note ? [{ label: shown.note.label, value: shown.note.text }] : []),
                            ...shown.steps.filter((step) => step.at).map((step) => ({ label: step.label, value: formatWorkspaceDateTime(step.at!) })),
                            {
                                label: shown.direction === "IN" ? "From" : "To", value: (
                                    <>
                                        {record ? <Link href={record} className={LINK}>{who?.name}</Link> : who?.name}
                                        {who?.phone && who.phone !== who.name ? <span className="text-muted-foreground"> {who.phone}</span> : who?.phoneHidden ? <span className="text-muted-foreground"> Number hidden</span> : null}
                                        {who?.leadId ? <button type="button" className={`${LINK} ml-2 text-sm`} onClick={() => onOnlyLead(who.leadId!)}>{who.leadClosed ? "Only this student's messages" : "Only this lead's messages"}</button> : null}
                                    </>
                                ),
                            },
                            { label: shown.direction === "IN" ? "Received on" : "Sent from", value: [shown.number.phone, shown.number.name].filter(Boolean).join(" · ") },
                            { label: "Direction", value: DIRECTIONS[shown.direction] },
                            { label: "Source", value: shown.sourceText },
                            ...(shown.sender ? [{ label: "Sent by", value: shown.sender }] : []),
                            ...(shown.template ? [{ label: "Template", value: shown.template }] : []),
                            ...(shown.line && !shown.template ? [{ label: "Message", value: shown.line }] : []),
                            ...(shown.billing ? [{ label: "Meta's billing category", value: `${shown.billing.category}${shown.billing.billable ? "" : " (not billable)"}` }] : []),
                            { label: "Chat", value: <Link href={inboxChatHref(shown.chatId)} className={LINK}>Open the chat</Link> },
                        ]} />
                    )}
            </StandardDialog>
            <WhatsAppMessageDialog value={viewing && shown ? { chatId: shown.chatId, message: shown.message } : null} onClose={() => setViewing(false)} />
        </>
    );
}
