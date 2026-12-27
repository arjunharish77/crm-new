"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Clock, Minus, X } from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { RecordPicker } from "@/components/common/record-picker";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useChatOpportunity } from "@/components/whatsapp/chat-about";
import { ChatComposer, type PendingMessage } from "@/components/whatsapp/chat-composer";
import { MessageBubble, messageText } from "@/components/whatsapp/message-bubble";
import { useChatSignal } from "@/components/whatsapp/use-chat-signal";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, formatWorkspaceDateParts, formatWorkspaceTime, isWorkspaceToday } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { chatRecordHref, timeLeft, type ChatMessage, type ChatNumber, type ChatPage, type ChatSummary } from "@/lib/whatsapp/chat-types";
import { mergeLatest } from "@/lib/whatsapp/merge-messages";

export function ChatThread({ chatId, onBack, onChat, onClose, numbers, canSend, canUseLeads, onRead, beside = false, actions, notice }: {
    chatId: string; onBack: () => void; onChat: (id: string) => void; numbers: ChatNumber[]; canSend: boolean; canUseLeads: boolean; onRead: () => void;
    /** Closes the window the chat is in. Left out on the inbox page, where the chat is part of the page. */
    onClose?: () => void;
    /** The list of chats is beside this one on a wide screen (the inbox page): "All chats" shows on a phone only. */
    beside?: boolean;
    /** The inbox page's own buttons in the heading (assign, add as a lead) and a line under it. `reload` reads the chat again. */
    actions?: (chat: ChatSummary, reload: () => void) => React.ReactNode;
    notice?: (chat: ChatSummary) => React.ReactNode;
}) {
    const [page, setPage] = useState<ChatPage | null>(null);
    const [failure, setFailure] = useState<string | null>(null);
    const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
    const [pending, setPending] = useState<PendingMessage[]>([]);
    const [now, setNow] = useState(() => Date.now());
    const scroller = useRef<HTMLDivElement>(null);
    // Follow new messages only while the reader is at the end; after "older", stay on the same message.
    const atEnd = useRef(true);
    const lastTop = useRef(0);
    const keepFromBottom = useRef<number | null>(null);
    const request = useRef(0);

    const load = useCallback(async () => {
        const mine = ++request.current;
        try {
            const next = await apiFetch<ChatPage>(`/communications/whatsapp/chats/${chatId}`);
            if (mine !== request.current) return;
            setPage((current) => {
                const { messages, keptOlder } = mergeLatest(current?.messages ?? [], next.messages, next.hasMore);
                return { ...next, messages, hasMore: keptOlder ? current!.hasMore : next.hasMore };
            });
            setFailure(null);
            setNow(Date.now());
        } catch (error) {
            if (mine === request.current) setFailure((error as Error)?.message || "The chat couldn't be loaded");
        }
    }, [chatId]);
    useEffect(() => { void load(); }, [load]);
    useChatSignal(page?.ref ?? null, () => void load());

    useEffect(() => {
        document.documentElement.dataset.openChat = chatId;
        return () => { delete document.documentElement.dataset.openChat; };
    }, [chatId]);

    // The countdown, and one refresh when it runs out so the box changes to templates only.
    const closesAt = page?.chat.window.closesAt ?? null;
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30_000);
        return () => clearInterval(timer);
    }, []);
    const left = timeLeft(closesAt, now);
    const wasOpen = page?.chat.window.open === true;
    useEffect(() => { if (wasOpen && !left) void load(); }, [wasOpen, left, load]);

    // Seen means shown on a tab someone is looking at. useChatSignal reloads when the tab comes back.
    const unread = page?.chat.unread === true;
    const newest = page?.messages.at(-1)?.id;
    useEffect(() => {
        if (!unread || document.visibilityState !== "visible") return;
        apiFetch(`/communications/whatsapp/chats/${chatId}/read`, { method: "POST" }).then(onRead, () => undefined);
    }, [unread, newest, chatId, onRead]);

    useLayoutEffect(() => {
        const box = scroller.current;
        if (!box) return;
        if (keepFromBottom.current !== null) { box.scrollTop = box.scrollHeight - keepFromBottom.current; keepFromBottom.current = null; }
        else if (atEnd.current) box.scrollTop = box.scrollHeight;
    }, [page?.messages, pending]);

    // A photo gets its height after it loads.
    const follow = useCallback(() => { const box = scroller.current; if (box && atEnd.current) box.scrollTop = box.scrollHeight; }, []);

    const older = async () => {
        const first = page?.messages[0];
        if (!first) return;
        try {
            const next = await apiFetch<ChatPage>(`/communications/whatsapp/chats/${chatId}?${new URLSearchParams({ before: first.at, beforeId: first.id })}`);
            const box = scroller.current;
            if (box) keepFromBottom.current = box.scrollHeight - box.scrollTop;
            setPage((current) => {
                if (!current || current.messages[0]?.id !== first.id) return current;
                return { ...current, messages: [...next.messages, ...current.messages], hasMore: next.hasMore };
            });
        } catch {
            toast.error("Older messages couldn't be loaded");
        }
    };
    const openedFrom = useChatOpportunity(page?.chat.leadId ?? null);
    const changeNumber = async (numberId: string) => {
        if (!page?.chat.leadId || numberId === page.chat.number.id) return;
        const opportunityId = openedFrom ?? page.chat.opportunityId;
        try {
            onChat((await apiFetch<{ conversationId: string }>("/communications/whatsapp/chats", { method: "POST", body: JSON.stringify({ leadId: page.chat.leadId, numberId, ...(opportunityId ? { opportunityId } : {}) }) })).conversationId);
        } catch (error) {
            toast.error((error as Error)?.message || "The number couldn't be changed");
        }
    };
    const link = async (leadId: string | null) => {
        if (!leadId) return;
        try {
            await apiFetch(`/communications/whatsapp/chats/${chatId}/link`, { method: "POST", body: JSON.stringify({ leadId }) });
            toast.success("Chat linked to the lead");
            await load();
        } catch (error) {
            toast.error((error as Error)?.message || "The chat couldn't be linked");
        }
    };

    const chat = page?.chat;
    const about = chat ? [chat.phoneHidden ? "Number hidden" : chat.phone, chat.username ? `@${chat.username}` : null, chat.leadClosed ? chat.opportunityTitle ?? "Opportunity" : chat.leadId ? chat.ownerName ?? "No owner" : null].filter(Boolean).join(" · ") : "";
    const record = chat ? chatRecordHref(chat) : null;
    const choices = chat && !numbers.some((number) => number.id === chat.number.id) ? [chat.number, ...numbers] : numbers;
    return (
        <>
            <header className="flex items-center gap-1 border-b px-2 py-2">
                <IconButton label="All chats" onClick={onBack} className={beside ? "md:hidden" : undefined}><ArrowLeft className="size-4" /></IconButton>
                <div className="min-w-0 flex-1 px-1">
                    {!chat ? <Skeleton className="h-5 w-32" /> : record ? (
                        <Link
                            href={record} className="block truncate text-base font-semibold hover:underline"
                            // On a phone the window covers the page the link opens.
                            onClick={() => { if (window.matchMedia("(max-width: 767px)").matches) onClose?.(); }}
                        >{chat.name}</Link>
                    ) : <h2 className="truncate text-base font-semibold">{chat.name}</h2>}
                    {about ? <p className="truncate text-xs text-muted-foreground">{about}</p> : null}
                </div>
                {chat && actions ? actions(chat, () => void load()) : null}
                {onClose ? <IconButton label="Close" onClick={onClose}><Minus className="size-4" /></IconButton> : null}
            </header>
            {chat && notice ? notice(chat) : null}
            {chat ? (
                <div className="flex min-h-10 items-center justify-between gap-2 border-b bg-muted/50 px-4 py-1.5 text-xs">
                    {choices.length > 1 && chat.leadId && canSend ? (
                        <Select value={chat.number.id} onValueChange={(id) => void changeNumber(id)}>
                            <SelectTrigger size="sm" aria-label="Our WhatsApp number" className="min-w-0 text-xs"><SelectValue /></SelectTrigger>
                            <SelectContent>{choices.map((number) => <SelectItem key={number.id} value={number.id}>{[number.phone, number.name].filter(Boolean).join(" · ")}</SelectItem>)}</SelectContent>
                        </Select>
                    ) : <span className="min-w-0 truncate text-muted-foreground">On {[chat.number.phone, chat.number.name].filter(Boolean).join(" · ")}</span>}
                    <span className={cn("shrink-0 tabular-nums", left ? "font-medium" : "text-muted-foreground")}>{left ? `${left} left to reply` : closesAt ? "Reply time over" : null}</span>
                </div>
            ) : null}
            {chat && !chat.leadId && canSend && canUseLeads ? (
                <div className="space-y-1.5 border-b px-4 py-3">
                    <Label htmlFor="whatsapp-link-lead">This person isn&apos;t a lead yet. Whose chat is it?</Label>
                    <RecordPicker id="whatsapp-link-lead" entity="lead" value={null} keepSelection={false} placeholder="Find a lead" onChange={(id) => void link(id)} />
                </div>
            ) : null}
            <div
                ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3"
                onScroll={(event) => {
                    // Only scrolling up leaves the end. A photo that just loaded also moves the end away, and must not count.
                    const box = event.currentTarget;
                    if (box.scrollHeight - box.scrollTop - box.clientHeight < 60) atEnd.current = true;
                    else if (box.scrollTop < lastTop.current) atEnd.current = false;
                    lastTop.current = box.scrollTop;
                }}
            >
                {failure && !page ? <ErrorState variant="inline" title="The chat couldn't be loaded" description={failure} onRetry={() => void load()} /> : !page ? (
                    <div className="space-y-3" aria-hidden><Skeleton className="h-10 w-2/3" /><Skeleton className="ml-auto h-10 w-1/2" /><Skeleton className="h-16 w-3/4" /></div>
                ) : (
                    <>
                        {page.hasMore ? <div className="pb-2 text-center"><Button size="sm" variant="ghost" onClick={() => void older()}>Show older messages</Button></div> : null}
                        {!page.messages.length ? <p className="py-5 text-center text-sm text-muted-foreground">{canSend ? "No messages yet. WhatsApp needs a template for the first one." : "No messages yet."}</p> : null}
                        <ol role="log" aria-label="Messages" className="space-y-2">
                            {page.messages.map((message, index) => {
                                const day = formatWorkspaceDate(message.at);
                                const newDay = index === 0 || formatWorkspaceDate(page.messages[index - 1].at) !== day;
                                return (
                                    <Fragment key={message.id}>
                                        {newDay ? <li className="py-1 text-center text-xs text-muted-foreground">{isWorkspaceToday(message.at) ? "Today" : formatWorkspaceDateParts(message.at, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}</li> : null}
                                        <MessageBubble message={message} chatId={chatId} onShown={follow} quoted={message.replyTo ? page.messages.find((item) => item.providerId === message.replyTo) ?? null : null} onReply={canSend && page.canText && message.providerId ? () => setReplyTo(message) : null} />
                                    </Fragment>
                                );
                            })}
                            {pending.map((message) => (
                                <li key={message.key} className="flex flex-row-reverse">
                                    <div className="max-w-[82%] space-y-1 rounded-lg bg-primary/10 px-3 py-2 text-sm"><p className="whitespace-pre-wrap break-words">{message.body}</p><p className="flex justify-end text-xs text-muted-foreground" title="Sending"><Clock className="size-4" aria-hidden /><span className="sr-only">Sending</span></p></div>
                                </li>
                            ))}
                        </ol>
                    </>
                )}
            </div>
            {page && canSend ? (
                <>
                    {replyTo && page.canText ? (
                        <div className="flex items-center gap-2 border-t bg-muted/50 py-1.5 pl-4 pr-2 text-xs">
                            <p className="min-w-0 flex-1 truncate"><span className="font-medium">Replying to: </span>{messageText(replyTo)}</p>
                            <IconButton label="Don't reply to this message" onClick={() => setReplyTo(null)}><X className="size-4" /></IconButton>
                        </div>
                    ) : null}
                    <ChatComposer
                        page={page} replyTo={page.canText ? replyTo?.providerId ?? null : null}
                        onPending={(message) => { atEnd.current = true; setReplyTo(null); setPending((current) => [...current, message]); }}
                        onDone={(key) => void load().then(() => setPending((current) => current.filter((message) => message.key !== key)))}
                    />
                </>
            ) : null}
        </>
    );
}
