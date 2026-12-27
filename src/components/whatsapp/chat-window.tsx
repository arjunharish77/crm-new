"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Minus, Plus, Search } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { SegmentedControl } from "@/components/common/page-tabs";
import { RecordPicker } from "@/components/common/record-picker";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ChatThread } from "@/components/whatsapp/chat-thread";
import { useChatSignal } from "@/components/whatsapp/use-chat-signal";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceRelativeTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { kindName, timeLeft, type ChatNumber, type ChatSummary, type ChatView } from "@/lib/whatsapp/chat-types";
import { INBOX_PATH } from "@/lib/whatsapp/inbox";

const VIEW_NAMES: Record<ChatView, string> = { MINE: "Mine", UNREAD: "Unread", UNKNOWN: "Not leads yet", ALL: "All" };
// An admin looks after the whole workspace, so theirs opens on every chat.
const viewsFor = (isAdmin: boolean): ChatView[] => (isAdmin ? ["ALL", "UNREAD", "MINE", "UNKNOWN"] : ["MINE", "UNREAD", "UNKNOWN", "ALL"]);
const EMPTY: Record<ChatView, string> = {
    MINE: "Chats with your leads appear here.", UNREAD: "You've read everything.", UNKNOWN: "Messages from people who aren't leads yet appear here.", ALL: "No WhatsApp chats yet.",
};

export function ChatWindow({ chatId, onChat, onClose, numbers, canSend, canUseLeads, isAdmin, onRead }: {
    chatId: string | null; onChat: (id: string | null) => void; onClose: () => void; numbers: ChatNumber[]; canSend: boolean;
    /** May choose a lead to write to; someone with Opportunities only starts a chat from the opportunity. */
    canUseLeads: boolean; isAdmin: boolean; onRead: () => void;
}) {
    // Kept here so going back from a chat returns to the same list and search.
    const [view, setView] = useState<ChatView>(() => viewsFor(isAdmin)[0]);
    const [term, setTerm] = useState("");
    return (
        // Docked and not modal: the page behind stays usable, like the phone panel.
        <aside
            id="whatsapp-window" aria-label="WhatsApp chats"
            onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented) onClose(); }}
            className="fixed inset-0 z-40 flex flex-col overflow-hidden bg-card md:inset-auto md:bottom-20 md:right-4 xl:right-[calc(1rem+var(--help-panel,0px))] md:h-[min(640px,calc(100dvh-10rem))] md:w-[400px] md:rounded-xl md:border md:shadow-dialog"
        >
            {chatId
                ? <ChatThread key={chatId} chatId={chatId} onBack={() => onChat(null)} onChat={onChat} onClose={onClose} numbers={numbers} canSend={canSend} canUseLeads={canUseLeads} onRead={onRead} />
                : <ChatList onChat={onChat} onClose={onClose} canStart={canSend && canUseLeads} views={viewsFor(isAdmin)} view={view} setView={setView} term={term} setTerm={setTerm} showNumber={numbers.length > 1} />}
        </aside>
    );
}

type ListPage = { chats: ChatSummary[]; hasMore: boolean; refs: { inbox: string } };

function ChatList({ onChat, onClose, canStart, views, view, setView, term, setTerm, showNumber }: {
    onChat: (id: string) => void; onClose: () => void; canStart: boolean; views: ChatView[]; view: ChatView; setView: (view: ChatView) => void; term: string; setTerm: (term: string) => void; showNumber: boolean;
}) {
    const [page, setPage] = useState<ListPage | null>(null);
    const [failed, setFailed] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [picking, setPicking] = useState(false);
    const request = useRef(0);

    const load = useCallback(async () => {
        const mine = ++request.current;
        try {
            const next = await apiFetch<ListPage>(`/communications/whatsapp/chats?${new URLSearchParams({ view, search: term.trim() })}`);
            if (mine === request.current) { setPage(next); setFailed(false); }
        } catch {
            if (mine === request.current) setFailed(true);
        }
    }, [view, term]);
    useEffect(() => {
        const timer = setTimeout(() => void load(), term ? 250 : 0);
        return () => clearTimeout(timer);
    }, [load, term]);
    useChatSignal(page?.refs.inbox ?? null, () => void load());

    const more = async () => {
        const last = page?.chats.at(-1)?.lastMessageAt;
        if (!page || !last) return;
        const mine = request.current;
        setLoadingMore(true);
        try {
            const next = await apiFetch<ListPage>(`/communications/whatsapp/chats?${new URLSearchParams({ view, search: term.trim(), before: last })}`);
            if (mine === request.current) setPage({ ...next, chats: [...page.chats, ...next.chats.filter((chat) => !page.chats.some((shown) => shown.id === chat.id))] });
        } catch {
            toast.error("More chats couldn't be loaded");
        } finally {
            setLoadingMore(false);
        }
    };
    const start = async (leadId: string | null) => {
        if (!leadId) return;
        try {
            onChat((await apiFetch<{ conversationId: string }>("/communications/whatsapp/chats", { method: "POST", body: JSON.stringify({ leadId }) })).conversationId);
        } catch (error) {
            toast.error((error as Error)?.message || "The chat couldn't be opened");
        }
    };

    return (
        <>
            <header className="flex items-center gap-1 border-b py-2 pl-4 pr-2">
                <h2 className="min-w-0 text-base font-semibold">WhatsApp</h2>
                {/* The full page: every list, the team's chats and assigning. The window closes so it doesn't cover the page. */}
                <span className="min-w-0 flex-1 pl-2"><Link href={INBOX_PATH} onClick={onClose} className="rounded-sm text-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Open inbox</Link></span>
                {canStart ? <Button size="sm" variant="outline" aria-expanded={picking} onClick={() => setPicking((current) => !current)}><Plus className="size-4" aria-hidden />New chat</Button> : null}
                <IconButton label="Close" onClick={onClose}><Minus className="size-4" /></IconButton>
            </header>
            {picking ? <div className="space-y-1.5 border-b px-4 py-3"><Label htmlFor="whatsapp-new-chat">Who do you want to write to?</Label><RecordPicker id="whatsapp-new-chat" entity="lead" value={null} keepSelection={false} placeholder="Find a lead" onChange={(id) => void start(id)} /></div> : null}
            <div className="space-y-2 border-b px-4 py-3">
                <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                    <Input type="search" value={term} onChange={(event) => setTerm(event.target.value)} aria-label="Search chats" placeholder="Search by name or number" maxLength={80} className="pl-8" />
                </div>
                <SegmentedControl options={views.map((value) => ({ value, label: VIEW_NAMES[value] }))} value={view} onChange={(next) => { setPage(null); setView(next); }} label="Which chats" />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
                {failed && !page ? <div className="p-4"><ErrorState variant="inline" title="Chats couldn't be loaded" onRetry={() => void load()} /></div> : !page ? (
                    <div className="space-y-4 p-4" aria-hidden>{[0, 1, 2, 3].map((row) => <div key={row} className="space-y-2"><Skeleton className="h-4 w-32" /><Skeleton className="h-3 w-full" /></div>)}</div>
                ) : !page.chats.length ? (
                    <EmptyState variant="inline" kind={term ? "no-match" : "empty"} title={term ? "No chats match" : "Nothing here"} description={term ? canStart ? "Try another name or number. To write to a lead for the first time, choose New chat." : "Try another name or number." : EMPTY[view]} />
                ) : (
                    <ul>
                        {page.chats.map((chat) => <li key={chat.id}><ChatRow chat={chat} showPhone={page.chats.some((other) => other.id !== chat.id && other.name === chat.name)} showNumber={showNumber} onOpen={() => onChat(chat.id)} /></li>)}
                        {page.hasMore ? <li className="p-3 text-center"><Button variant="ghost" size="sm" disabled={loadingMore} onClick={() => void more()}>{loadingMore ? "Loading…" : "Show older chats"}</Button></li> : null}
                    </ul>
                )}
            </div>
        </>
    );
}

// One lead can write from two phones, and two leads can share a name: the phone tells such rows apart.
function ChatRow({ chat, showPhone, showNumber, onOpen }: { chat: ChatSummary; showPhone: boolean; showNumber: boolean; onOpen: () => void }) {
    const { preview } = chat;
    const text = preview.text || kindName(preview.kind) || "";
    const left = timeLeft(chat.window.closesAt, Date.now());
    return (
        <button type="button" onClick={onOpen} className="flex w-full items-start gap-3 border-b px-4 py-3 text-left hover:bg-muted/60 focus-visible:bg-muted focus-visible:outline-none">
            <span aria-hidden className={cn("mt-1.5 size-2 shrink-0 rounded-full", chat.unread ? "bg-primary" : "bg-transparent")} />
            <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                    <span className={cn("min-w-0 flex-1 truncate text-sm", chat.unread ? "font-semibold" : "font-medium")}>{chat.name}{chat.unread ? <span className="sr-only"> (unread)</span> : null}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{formatWorkspaceRelativeTime(chat.lastMessageAt)}</span>
                </span>
                <span className={cn("block truncate text-sm", chat.unread ? "text-foreground" : "text-muted-foreground")}>{preview.direction === "OUT" ? (preview.status === "FAILED" ? "Not delivered: " : "You: ") : ""}{text}</span>
                <span className="block truncate text-xs text-muted-foreground">{[showPhone && chat.phone !== chat.name ? chat.phone : null, chat.leadClosed ? chat.opportunityTitle ?? "Opportunity" : chat.ownerName ?? (chat.leadId ? "No owner" : "Not a lead yet"), left ? `${left} to reply` : null, showNumber ? `on ${chat.number.name ?? chat.number.phone}` : null].filter(Boolean).join(" · ")}</span>
            </span>
        </button>
    );
}
