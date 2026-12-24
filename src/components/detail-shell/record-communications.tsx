"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Mail, MessageSquareText, PhoneIncoming, PhoneOutgoing, Play, RefreshCw, Send } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { humanizeEnum } from "@/lib/display/status";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { StatusBadge } from "@/components/common/status-badge";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { callStatusLabel, callSummary } from "@/components/records/call-words";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

type Message = { id: string; channel: string; eventType: string; subject: string | null; body: string | null; recipient: string | null; occurredAt: string };
type Call = { id: string; direction: string; status: string; duration: number | null; startedAt: string; hasRecording: boolean; isExpired: boolean; transcript: string | null };

const CHANNEL_LABEL: Record<string, string> = { EMAIL: "Email", SMS: "SMS", WHATSAPP: "WhatsApp" };
const CHANNEL_ICON: Record<string, typeof Mail> = { WHATSAPP: MessageSquareText, SMS: Send };

export function MessageRow({ message }: { message: Message }) {
    const Icon = CHANNEL_ICON[message.channel] ?? Mail;
    const channel = CHANNEL_LABEL[message.channel] ?? humanizeEnum(message.channel);
    return (
        <li className="flex items-start gap-3 px-3 py-2.5">
            <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 break-words text-sm font-medium">{message.subject || channel}</span>
                    <StatusBadge kind="delivery" value={message.eventType} />
                </div>
                {message.body ? <p className="line-clamp-2 whitespace-pre-wrap break-words text-sm text-muted-foreground">{message.body}</p> : null}
                <p className="break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">{[message.subject ? channel : null, message.recipient, formatWorkspaceDateTime(message.occurredAt)].filter(Boolean).join(" · ")}</p>
            </div>
        </li>
    );
}

export function CallRow({ call, busy, onOpen }: { call: Call; busy: boolean; onOpen: (call: Call, action: "PLAY" | "DOWNLOAD") => void }) {
    const Icon = String(call.direction).toUpperCase() === "INBOUND" ? PhoneIncoming : PhoneOutgoing;
    return (
        <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
            <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{callSummary(call)}</p>
                <p className="text-xs text-muted-foreground">{[callStatusLabel(call.status), formatWorkspaceDateTime(call.startedAt), call.isExpired ? "Recording expired" : null].filter(Boolean).join(" · ")}</p>
            </div>
            {call.hasRecording && !call.isExpired ? (
                <div className="flex items-center gap-1">
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => onOpen(call, "PLAY")}><Play className="size-4" />Play</Button>
                    <Button variant="ghost" size="icon-sm" disabled={busy} aria-label="Download recording" onClick={() => onOpen(call, "DOWNLOAD")}><Download className="size-4" /></Button>
                </div>
            ) : null}
        </li>
    );
}

// The Communications tab: the messages and calls of one lead or opportunity, with one Refresh. A call's
// recording buttons show only when there is a recording to open. Calls need the Telephony module.
export function RecordCommunications({ entityType, entityId }: { entityType: "LEAD" | "OPPORTUNITY"; entityId: string }) {
    const confirm = useConfirm();
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const [messages, setMessages] = useState<Message[] | null>(null);
    const [calls, setCalls] = useState<Call[] | null>(null);
    const [failed, setFailed] = useState({ messages: false, calls: false });
    const [loading, setLoading] = useState(true);
    const [attempt, setAttempt] = useState(0);
    const refresh = () => setAttempt((value) => value + 1);

    useEffect(() => {
        const controller = new AbortController();
        const get = <T,>(path: string) => apiFetch<T[]>(path, { signal: controller.signal }).then((rows) => (Array.isArray(rows) ? rows : [])).catch(() => null);
        const id = encodeURIComponent(entityId);
        setLoading(true);
        Promise.all([
            get<Message>(`/communications/events?entityType=${entityType}&entityId=${id}`),
            telephonyEnabled ? get<Call>(`/telephony/call-recordings?${entityType === "LEAD" ? "leadId" : "opportunityId"}=${id}`) : Promise.resolve([]),
        ]).then(([messageRows, callRows]) => {
            if (controller.signal.aborted) return;
            if (messageRows) setMessages(messageRows);
            if (callRows) setCalls(callRows);
            setFailed({ messages: !messageRows, calls: !callRows });
            setLoading(false);
        });
        return () => controller.abort();
    }, [entityType, entityId, telephonyEnabled, attempt]);

    const busyRef = useRef(false);
    const [busy, setBusy] = useState(false);
    const [recording, setRecording] = useState<{ url: string; action: "PLAY" | "DOWNLOAD" } | null>(null);
    const [recordingError, setRecordingError] = useState("");
    const openRecording = useCallback(async (call: Call, action: "PLAY" | "DOWNLOAD") => {
        if (busyRef.current) return;
        if (!(await confirm({ title: action === "PLAY" ? "Play recording?" : "Download recording?", description: "This call may have been recorded with the caller's consent under your organization's calling policy.", confirmLabel: action === "PLAY" ? "Play" : "Download" }))) return;
        busyRef.current = true;
        setBusy(true);
        setRecording(null);
        setRecordingError("");
        try {
            const result = await apiFetch<{ recordingUrl: string }>(`/telephony/call-recordings/${call.id}?action=${action}`);
            const url = new URL(result.recordingUrl, window.location.origin);
            if (!["https:", "http:"].includes(url.protocol)) throw new Error("The recording link isn't valid. Try again.");
            setRecording({ url: url.href, action });
        } catch (error: any) {
            setRecordingError(error?.message || "The recording couldn't be opened. Try again.");
        } finally {
            busyRef.current = false;
            setBusy(false);
        }
    }, [confirm]);

    // A page at a time, so a record with a long history isn't a long scroll.
    const messagePages = usePagedList(messages ?? [], 10, entityId);
    const callPages = usePagedList(calls ?? [], 10, entityId);

    const skeleton = <div className="space-y-2" aria-busy="true"><Skeleton className="h-12" /><Skeleton className="h-12" /></div>;
    return (
        <div className="space-y-4">
            <section aria-labelledby="record-messages-heading" className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                    <h3 id="record-messages-heading" className="text-sm font-semibold">Messages</h3>
                    <Button variant="outline" size="sm" onClick={refresh} disabled={loading}><RefreshCw className={loading ? "size-4 animate-spin motion-reduce:animate-none" : "size-4"} />Refresh</Button>
                </div>
                {failed.messages ? <ErrorState variant="inline" description="Messages couldn't be loaded." onRetry={refresh} /> : null}
                {!messages ? (failed.messages ? null : skeleton)
                    : messages.length ? <ul className="divide-y rounded-lg border">{messagePages.items.map((message) => <MessageRow key={message.id} message={message} />)}</ul>
                        : <p className="text-sm text-muted-foreground">No emails, SMS or WhatsApp messages yet.</p>}
                <ListPager paging={messagePages} label="Messages" />
            </section>
            {telephonyEnabled ? (
                <section aria-labelledby="record-calls-heading" className="space-y-2">
                    <h3 id="record-calls-heading" className="text-sm font-semibold">Calls</h3>
                    {recordingError ? <p role="alert" className="break-words text-sm text-destructive">{recordingError}</p> : null}
                    {recording ? (
                        <div role="status" className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
                            The recording is ready.
                            <Button asChild variant="outline" size="sm"><a href={recording.url} target="_blank" rel="noopener noreferrer">{recording.action === "PLAY" ? "Open recording" : "Open download"}</a></Button>
                        </div>
                    ) : null}
                    {failed.calls ? <ErrorState variant="inline" description="Calls couldn't be loaded." onRetry={refresh} /> : null}
                    {!calls ? (failed.calls ? null : skeleton)
                        : calls.length ? <ul className="divide-y rounded-lg border">{callPages.items.map((call) => <CallRow key={call.id} call={call} busy={busy} onOpen={openRecording} />)}</ul>
                            : <p className="text-sm text-muted-foreground">No calls yet.</p>}
                    <ListPager paging={callPages} label="Calls" />
                </section>
            ) : null}
        </div>
    );
}
