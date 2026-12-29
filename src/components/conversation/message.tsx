import type { ReactNode } from "react";
import { Lock } from "lucide-react";
import { PersonAvatar } from "@/components/conversation/person-avatar";
import { cn } from "@/lib/utils";

// How a message, a note and a line about something that happened look, in every conversation of the CRM.

export type MessageTone = "theirs" | "mine" | "note" | "gone";
const TONES: Record<MessageTone, string> = {
    theirs: "border-transparent bg-muted",
    mine: "border-primary/15 bg-primary/10",
    // Only colleagues see it: its own colour and a line around it, and always the words as well.
    note: "border-status-warning-foreground/25 bg-status-warning/45 dark:bg-status-warning/70",
    gone: "border-dashed bg-card",
};

export function ConversationMessage({ name, tone, mine = false, together = false, time, noteLabel, extra, wide = false, hint, menu, children }: {
    name: string;
    tone: MessageTone;
    /** Written by the person looking: at the right, without initials. */
    mine?: boolean;
    /** Right after another one by the same person: no name again. */
    together?: boolean;
    time?: ReactNode;
    /** "Team note": said in words above a note. */
    noteLabel?: string;
    /** More to say above the message, such as whether it was sent. */
    extra?: ReactNode;
    wide?: boolean;
    /** The whole date and time, when the mouse rests on it. */
    hint?: string;
    menu?: ReactNode;
    children: ReactNode;
}) {
    return (
        <li className={cn("group flex min-w-0 items-start gap-2", mine && "flex-row-reverse", together ? "mt-1" : "mt-3 first:mt-0")}>
            {mine ? null : together ? <span className="w-7 shrink-0" aria-hidden /> : <PersonAvatar name={name} className="mt-0.5" />}
            <div className={cn("flex min-w-0 max-w-[85%] flex-col", mine ? "items-end" : "items-start", wide && "w-full")}>
                <p className={cn("mb-0.5 flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 px-0.5 text-xs text-muted-foreground", mine && "justify-end", together && "sr-only")}>
                    <span className="font-medium text-foreground">{mine ? "You" : name}</span>
                    {noteLabel ? <span className="inline-flex items-center gap-1 font-medium text-status-warning-foreground"><Lock className="size-3" aria-hidden />{noteLabel}</span> : null}
                    {time}
                    {extra}
                </p>
                <div className={cn("flex min-w-0 max-w-full items-start gap-1", mine && "flex-row-reverse", wide && "w-full")}>
                    <div title={hint} className={cn("min-w-0 space-y-1 rounded-xl border px-3 py-2 text-sm", mine ? "rounded-tr-sm" : "rounded-tl-sm", wide && "w-full", TONES[tone])}>{children}</div>
                    {menu}
                </div>
            </div>
        </li>
    );
}

/** A new day, on a thin line. */
export function ConversationDay({ children }: { children: ReactNode }) {
    return <li className="mt-4 flex items-center gap-3 text-xs font-medium text-muted-foreground first:mt-0 before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">{children}</li>;
}

/** Something that happened: assigned, reopened, resolved. */
export function ConversationEvent({ teamOnly, children }: { teamOnly?: boolean; children: ReactNode }) {
    return (
        <li className="mt-2 flex justify-center">
            <span className="inline-flex max-w-[90%] items-start gap-1.5 rounded-xl bg-muted/60 px-2.5 py-1 text-center text-xs text-muted-foreground">
                {teamOnly ? <Lock className="mt-0.5 size-3 shrink-0" aria-label="Only the team sees this" /> : null}
                <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
            </span>
        </li>
    );
}
