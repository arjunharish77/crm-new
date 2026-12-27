"use client";

import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatWorkspaceRelativeTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { kindName, timeLeft } from "@/lib/whatsapp/chat-types";
import { INBOX_EMPTY, isLongWait, waitedText, type InboxChat, type InboxPage, type InboxView } from "@/lib/whatsapp/inbox";

// The inbox page's list of chats. Each row says whose chat it is, whether that person has read the
// customer's last message, and how long the customer has been waiting: what a manager looks for.

export function InboxList({ page, failed, view, narrowed, selectedId, showNumber, ownersHidden, now, loadingMore, onOpen, onMore, onRetry }: {
    page: InboxPage | null; failed: string | null; view: InboxView;
    /** A search or a filter is on: an empty list then means "nothing matches". */
    narrowed: boolean;
    selectedId: string | null; showNumber: boolean; ownersHidden: boolean; now: number; loadingMore: boolean;
    onOpen: (id: string) => void; onMore: () => void; onRetry: () => void;
}) {
    if (failed && !page) return <div className="p-3"><ErrorState variant="inline" title="Chats couldn't be loaded" description={failed} onRetry={onRetry} /></div>;
    // Rows of the height they will have, so nothing moves when the chats arrive.
    if (!page) return <div aria-hidden>{[0, 1, 2, 3, 4, 5, 6, 7].map((row) => <div key={row} className="space-y-2 border-b px-4 py-3"><Skeleton className="h-4 w-40" /><Skeleton className="h-4 w-full" /><Skeleton className="h-3 w-48" /></div>)}</div>;
    if (!page.chats.length) {
        return <EmptyState variant="inline" kind={narrowed ? "no-match" : "empty"} title={narrowed ? "No chats match" : "Nothing here"} description={narrowed ? "Try another name or number, or clear the filters." : INBOX_EMPTY[view]} />;
    }
    return (
        <ul>
            {page.chats.map((chat) => (
                <li key={chat.id}>
                    <InboxRow
                        chat={chat} selected={chat.id === selectedId} now={now} showNumber={showNumber} ownersHidden={ownersHidden} onOpen={() => onOpen(chat.id)}
                        // One lead can write from two phones, and two leads can share a name: the phone tells such rows apart.
                        showPhone={page.chats.some((other) => other.id !== chat.id && other.name === chat.name)}
                    />
                </li>
            ))}
            {page.hasMore ? <li className="p-3 text-center"><Button variant="ghost" size="sm" disabled={loadingMore} onClick={onMore}>{loadingMore ? "Loading…" : "Show more chats"}</Button></li> : null}
        </ul>
    );
}

function InboxRow({ chat, selected, showPhone, showNumber, ownersHidden, now, onOpen }: {
    chat: InboxChat; selected: boolean; showPhone: boolean; showNumber: boolean; ownersHidden: boolean; now: number; onOpen: () => void;
}) {
    const { preview } = chat;
    const text = preview.text || kindName(preview.kind) || "";
    const waited = waitedText(chat.waitingSince, now);
    const left = timeLeft(chat.window.closesAt, now);
    // Whose chat it is, for chats that aren't this person's own; and whether that person has read the last message.
    const whose = !chat.leadId ? "Not a lead yet" : chat.leadClosed ? chat.opportunityTitle ?? "Opportunity" : chat.mine || ownersHidden ? null : chat.ownerName ?? "No owner";
    const seen = chat.mine || chat.ownerSeen === null ? null : chat.ownerSeen ? "Read" : "Not read yet";
    const about = [showPhone && chat.phone !== chat.name ? chat.phone : null, whose, seen, !waited && left ? `${left} to reply` : null, showNumber ? `on ${chat.number.name ?? chat.number.phone}` : null].filter(Boolean).join(" · ");
    return (
        <button
            type="button" onClick={onOpen} aria-current={selected ? "true" : undefined}
            className={cn("flex w-full items-start gap-3 border-b px-4 py-2.5 text-left hover:bg-muted/60 focus-visible:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", selected && "bg-selected")}
        >
            <span aria-hidden className={cn("mt-1.5 size-2 shrink-0 rounded-full", chat.unread ? "bg-primary" : "bg-transparent")} />
            <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                    <span className={cn("min-w-0 flex-1 truncate text-sm", chat.unread ? "font-semibold" : "font-medium")}>{chat.name}{chat.unread ? <span className="sr-only"> (unread)</span> : null}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{formatWorkspaceRelativeTime(chat.lastMessageAt)}</span>
                </span>
                <span className={cn("block truncate text-sm", chat.unread ? "text-foreground" : "text-muted-foreground")}>{preview.direction === "OUT" ? (preview.status === "FAILED" ? "Not delivered: " : "Sent: ") : ""}{text}</span>
                <span className="flex items-baseline gap-2 text-xs text-muted-foreground">
                    <span className="min-w-0 flex-1 truncate" title={about}>{about}</span>
                    {waited ? <span className={cn("shrink-0 tabular-nums", isLongWait(chat.waitingSince, now) && "font-medium text-status-warning-foreground")}>Waiting {waited}</span> : null}
                </span>
            </span>
        </button>
    );
}
