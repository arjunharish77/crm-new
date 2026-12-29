"use client";

import type { ReactNode } from "react";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

// The one layout of a record that is a conversation (an internal ticket, a case): a heading with the actions,
// the chat with its writing box at the bottom, and the details beside it. Each part scrolls by itself, so the
// writing box never leaves the screen. When there is little room, Chat and Details become a switch.

/** A page as tall as the screen below the app's header. `back` is the link above the panel. */
export function ConversationPage({ back, children }: { back: ReactNode; children: ReactNode }) {
    return (
        <div className="@container min-w-0">
            {/* With the details beside the chat the panel goes to the bottom of the screen; without them it leaves room for the round chat button. */}
            <div className="flex h-[calc(100dvh-var(--app-header-offset,3rem)-4.75rem)] min-h-[26rem] min-w-0 flex-col max-md:h-[calc(100dvh-var(--app-header-offset,3rem)-7.75rem)] @3xl:-mb-12 @3xl:h-[calc(100dvh-var(--app-header-offset,3rem)-1.75rem)]">
                <div className="flex self-start">{back}</div>
                <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-xl border bg-card">{children}</div>
            </div>
        </div>
    );
}

export function ConversationLoading({ label }: { label: string }) {
    return (
        <div className="flex min-h-0 flex-1 flex-col" role="status" aria-label={label}>
            <div className="space-y-2 border-b px-4 py-3"><Skeleton className="h-6 w-2/3 max-w-md" /><Skeleton className="h-5 w-1/3" /></div>
            <div className="flex min-h-0 flex-1">
                <div className="flex-1 space-y-4 p-4"><Skeleton className="h-14 w-1/2" /><Skeleton className="ml-auto h-14 w-2/5" /><Skeleton className="h-14 w-3/5" /></div>
                <div className="hidden w-80 space-y-3 border-l p-4 @3xl:block">{[0, 1, 2, 3, 4].map((row) => <Skeleton key={row} className="h-5 w-full" />)}</div>
            </div>
        </div>
    );
}

export type ConversationPane = "chat" | "details";

/** The panel's own column: heading, notices, then the chat beside the details. */
export function ConversationShell({ header, notices, pane, onPane, chatLabel, switchLabel, chat, details }: {
    header: ReactNode;
    notices?: ReactNode;
    pane: ConversationPane;
    onPane: (pane: ConversationPane) => void;
    chatLabel: string;
    /** What the switch is for, for screen readers. */
    switchLabel: string;
    chat: ReactNode;
    details: ReactNode;
}) {
    return (
        <div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
            <header className="border-b px-4 py-2.5">{header}</header>
            {notices}
            <div className="border-b p-1.5 @3xl:hidden">
                <Segmented<ConversationPane> label={switchLabel} className="flex w-full [&>*]:flex-1" value={pane} onChange={onPane} options={[{ value: "chat", label: chatLabel }, { value: "details", label: "Details" }]} />
            </div>
            <div className="flex min-h-0 flex-1">
                <section aria-label={chatLabel} className={cn("flex min-h-0 min-w-0 flex-1 flex-col", pane !== "chat" && "@max-3xl:hidden")}>{chat}</section>
                <aside aria-label="Details" className={cn("flex min-h-0 min-w-0 flex-col @3xl:w-80 @3xl:shrink-0 @3xl:border-l @5xl:w-[22rem]", pane === "details" ? "@max-3xl:flex-1" : "@max-3xl:hidden")}>{details}</aside>
            </div>
        </div>
    );
}

/** Number and subject, the short facts under it, and the actions at the right (below them when there is no room). */
export function ConversationHeading({ as: Title = "h1", code, title, facts, actions, corner, cornerOnPhone = false }: {
    as?: "h1" | "h2";
    code: string;
    title: string;
    facts: ReactNode;
    actions?: ReactNode;
    /** The three dots and, in a window, Close: always at the top right. */
    corner?: ReactNode;
    /** The corner holds only what a phone has no room for elsewhere. */
    cornerOnPhone?: boolean;
}) {
    // Narrow: subject and corner, then the facts, then the actions. Wide: the actions stand beside the subject and its facts.
    return (
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 @3xl:grid-cols-[minmax(0,1fr)_auto_auto]">
            <Title className="line-clamp-2 min-w-0 text-lg font-semibold leading-6 [overflow-wrap:anywhere]" title={title}><span className="font-normal tabular-nums text-muted-foreground">{code}</span> {title}</Title>
            {corner ? <div className={cn("col-start-2 row-start-1 flex items-center gap-0.5 @3xl:col-start-3 @3xl:row-span-2 @3xl:self-center", cornerOnPhone && "sm:hidden")}>{corner}</div> : null}
            <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 text-sm @3xl:col-span-1 @3xl:col-start-1 @3xl:row-start-2">{facts}</div>
            {actions ? <div className="col-span-2 flex flex-wrap items-center gap-1.5 empty:hidden @3xl:col-span-1 @3xl:col-start-2 @3xl:row-span-2 @3xl:row-start-1 @3xl:self-center">{actions}</div> : null}
        </div>
    );
}

/** One fact in the details: its name at the left, the value at the right. */
export function DetailRow({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
    return (
        <div className={cn("grid min-w-0 grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-2 py-1 text-sm", className)}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
        </div>
    );
}

/** A part of the details with its own title. */
export function DetailBlock({ title, action, children }: { title: ReactNode; action?: ReactNode; children: ReactNode }) {
    return (
        <section className="border-t px-4 py-3 first:border-t-0">
            <div className="mb-1 flex min-h-7 items-center justify-between gap-2"><h3 className="text-sm font-semibold">{title}</h3>{action}</div>
            {children}
        </section>
    );
}
