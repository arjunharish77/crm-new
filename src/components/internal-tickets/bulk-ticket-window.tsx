"use client";

import { useEffect, useRef, useState } from "react";
import { BulkWindow, bulkCount } from "@/components/bulk-actions/bulk-window";
import { ErrorState } from "@/components/common/error-state";
import { ticketApi } from "@/components/internal-tickets/ticket-api";
import { TicketEditor } from "@/components/internal-tickets/ticket-editor";
import { AssignPicker, ColleagueSearch, type AssignTarget } from "@/components/internal-tickets/ticket-windows";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { PRIORITY_LABELS, TICKET_PRIORITIES, type TicketPriority } from "@/lib/internal-tickets/category";
import { ticketPath, type AssignChoices, type TicketPerson } from "@/lib/internal-tickets/types";

const NOUN = ["ticket", "tickets"] as const;
const AT_ONCE = 50;

export type BulkTicketKind = "assign" | "take" | "status" | "priority" | "note" | "addFollower" | "removeFollower";
type StatusChange = "wait" | "carryOn" | "resolve" | "reopen" | "cancel";
type Same = readonly [string, string];
const STATUS_CHANGES: Record<StatusChange, { side: "team" | "raiser"; name: string; help: string; field?: { label: string; needed: boolean; most: number }; done: string; same: Same }> = {
    wait: { side: "team", name: "Wait for the raiser", help: "The deadline is paused until they answer.", done: "set to wait for the raiser", same: ["was waiting already", "were waiting already"] },
    carryOn: { side: "team", name: "Carry on", help: "For tickets that wait for the raiser: the deadline counts again.", done: "set to carry on", same: ["was being worked on already", "were being worked on already"] },
    resolve: { side: "team", name: "Mark as resolved", help: "Each raiser is asked if it's solved.", field: { label: "What was done?", needed: true, most: 2000 }, done: "marked as resolved", same: ["was resolved already", "were resolved already"] },
    reopen: { side: "raiser", name: "Reopen", help: "For tickets you raised that are resolved or were closed a short while ago.", field: { label: "Why aren't they solved?", needed: true, most: 1000 }, done: "reopened", same: ["was open already", "were open already"] },
    cancel: { side: "raiser", name: "Cancel", help: "For tickets you raised and don't need any more. They can't be opened again.", field: { label: "Reason (optional)", needed: false, most: 1000 }, done: "cancelled", same: ["was cancelled already", "were cancelled already"] },
};

/** One change on all the ticked tickets. `team` and `raiser`: which sides this person is on in the list. */
export function BulkTicketWindow({ kind, selected: ticked, resolveIds, team, raiser, onClose, onDone }: { kind: BulkTicketKind; selected: number; resolveIds: () => Promise<string[]>; team: boolean; raiser: boolean; onClose: () => void; onDone: () => void }) {
    // As it was when the window opened: the list behind it goes on changing, and gets shorter while this runs.
    const [selected] = useState(ticked);
    const [openedAt] = useState(() => performance.now());
    const [target, setTarget] = useState<AssignTarget | null>(null);
    const [change, setChange] = useState<StatusChange | "">("");
    const [priority, setPriority] = useState<TicketPriority | "">("");
    const [person, setPerson] = useState<TicketPerson | null>(null);
    const [text, setText] = useState("");
    const [note, setNote] = useState<unknown>(null);
    // The same rows for the list of followers and for the change itself.
    const ids = useRef<Promise<string[]> | null>(null);
    const theIds = () => (ids.current ??= resolveIds().catch((error) => { ids.current = null; throw error; }));

    const many = bulkCount(selected, NOUN);
    const status = change ? STATUS_CHANGES[change] : null;
    const words: Record<BulkTicketKind, { title: string; confirm: string; done: string; same: Same; action: string; values: Record<string, unknown>; ready: boolean; subtitle?: string }> = {
        assign: { title: `Assign ${many}`, confirm: target ? `Assign to ${target.name}` : "Assign", done: target?.kind === "CATEGORY" ? "assigned to their own team" : `assigned to ${target?.name}`, same: ["was already with them", "were already with them"], action: "assign", values: { kind: target?.kind, targetId: target?.id, reason: text.trim() }, ready: !!target && !!text.trim(), subtitle: "The chats go with them, and the deadlines stay the same." },
        take: { title: `Take ${many} yourself`, confirm: "Take them", done: "assigned to you", same: ["was already yours", "were already yours"], action: "take", values: {}, ready: true },
        status: { title: `Change the status of ${many}`, confirm: status?.name ?? "Change status", done: status?.done ?? "", same: status?.same ?? ["", ""], action: change, values: change === "resolve" ? { note: text.trim() } : status?.field ? { reason: text.trim() || null } : {}, ready: !!status && (!status.field?.needed || !!text.trim()) },
        priority: { title: `Change the priority of ${many}`, confirm: "Change priority", done: `changed to ${priority ? PRIORITY_LABELS[priority] : ""}`, same: ["already had this priority", "already had this priority"], action: "priority", values: { priority }, ready: !!priority },
        note: { title: `Add a team note to ${many}`, confirm: "Add team note", done: "got the note", same: ["had this note already", "had this note already"], action: "note", values: { body: note }, ready: note !== null, subtitle: "The same note on each. Whoever raised them never sees it." },
        addFollower: { title: `Add a follower to ${many}`, confirm: person ? `Add ${person.name}` : "Add follower", done: `followed by ${person?.name} now`, same: ["was followed by them already", "were followed by them already"], action: "addFollower", values: { userId: person?.id }, ready: !!person, subtitle: "They can read the tickets and get their alerts." },
        removeFollower: { title: `Remove a follower from ${many}`, confirm: person ? `Remove ${person.name}` : "Remove follower", done: `not followed by ${person?.name} any more`, same: ["wasn't followed by them", "weren't followed by them"], action: "removeFollower", values: { userId: person?.id }, ready: !!person, subtitle: "Their alerts stop. They may still open tickets of their own team." },
    };
    const now = words[kind];
    return (
        <BulkWindow
            title={now.title} subtitle={now.subtitle} confirm={now.confirm} noun={NOUN} selected={selected} resolveIds={theIds} perRequest={AT_ONCE} ready={now.ready} dirty={!!text.trim() || note !== null}
            send={(part, runKey) => ticketApi.changeMany(part, runKey, now.action, kind === "assign" ? { ...now.values, openFor: Math.round(performance.now() - openedAt) } : now.values)}
            doneWords={now.done} sameWords={now.same} href={ticketPath} onClose={onClose} onDone={onDone}
        >
            {kind === "assign" ? (
                <>
                    <AssignField chosen={target} onChoose={setTarget} />
                    <div className="space-y-1.5">
                        <Label htmlFor="bulk-ticket-reason">Why are you assigning them?</Label>
                        <Textarea id="bulk-ticket-reason" rows={2} maxLength={1000} value={text} onChange={(event) => setText(event.target.value)} aria-describedby="bulk-ticket-reason-help" />
                        <p id="bulk-ticket-reason-help" className="text-xs text-muted-foreground">The people who raised them are told who has them now, but not why.</p>
                    </div>
                </>
            ) : null}
            {kind === "take" ? <p className="text-sm">You handle them from now on. A ticket that somebody has already stays with them.</p> : null}
            {kind === "status" ? (
                <>
                    <div className="space-y-1.5">
                        <Label htmlFor="bulk-ticket-status">What should happen?</Label>
                        <Select value={change} onValueChange={(value) => setChange(value as StatusChange)}>
                            <SelectTrigger id="bulk-ticket-status" className="w-full"><SelectValue placeholder="Choose" /></SelectTrigger>
                            <SelectContent>{(Object.keys(STATUS_CHANGES) as StatusChange[]).filter((key) => (STATUS_CHANGES[key].side === "team" ? team : raiser)).map((key) => <SelectItem key={key} value={key}>{STATUS_CHANGES[key].name}</SelectItem>)}</SelectContent>
                        </Select>
                        {status ? <p className="text-xs text-muted-foreground">{status.help}</p> : null}
                    </div>
                    {status?.field ? (
                        <div className="space-y-1.5">
                            <Label htmlFor="bulk-ticket-text">{status.field.label}</Label>
                            <Textarea id="bulk-ticket-text" rows={3} maxLength={status.field.most} value={text} onChange={(event) => setText(event.target.value)} />
                            {change === "resolve" ? <p className="text-xs text-muted-foreground">Everyone who raised one reads this.</p> : null}
                        </div>
                    ) : null}
                </>
            ) : null}
            {kind === "priority" ? (
                <div className="space-y-1.5">
                    <Label htmlFor="bulk-ticket-priority">New priority</Label>
                    <Select value={priority} onValueChange={(value) => setPriority(value as TicketPriority)}>
                        <SelectTrigger id="bulk-ticket-priority" className="w-full"><SelectValue placeholder="Choose a priority" /></SelectTrigger>
                        <SelectContent>{TICKET_PRIORITIES.map((value) => <SelectItem key={value} value={value}>{PRIORITY_LABELS[value]}</SelectItem>)}</SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">Deadlines follow the new priority.</p>
                </div>
            ) : null}
            {kind === "note" ? <TicketEditor ariaLabel="Team note" autoFocus onChange={(json, empty) => setNote(empty ? null : json)} /> : null}
            {kind === "addFollower" ? <ColleagueSearch isChosen={(id) => person?.id === id} onToggle={(next) => setPerson(person?.id === next.id ? null : next)} /> : null}
            {kind === "removeFollower" ? <FollowerField resolveIds={theIds} chosen={person} onChoose={setPerson} /> : null}
        </BulkWindow>
    );
}

/** Reads something once when the window opens, with "Try again". */
function useOnce<T>(read: () => Promise<T>) {
    const latest = useRef(read);
    const [state, setState] = useState<{ value: T | null; failure: string | null }>({ value: null, failure: null });
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let stale = false;
        setState({ value: null, failure: null });
        latest.current().then((value) => { if (!stale) setState({ value, failure: null }); }, (error: Error) => { if (!stale) setState({ value: null, failure: error?.message || "It couldn't be loaded." }); });
        return () => { stale = true; };
    }, [attempt]);
    return { ...state, again: () => setAttempt((current) => current + 1) };
}

function AssignField({ chosen, onChoose }: { chosen: AssignTarget | null; onChoose: (target: AssignTarget) => void }) {
    const { value, failure, again } = useOnce<AssignChoices>(ticketApi.assignMany);
    if (failure) return <ErrorState variant="inline" description="The list of people couldn't be loaded." onRetry={again} />;
    return value ? <AssignPicker choices={value} chosen={chosen} onChoose={onChoose} /> : <Skeleton className="h-56 w-full" />;
}

function FollowerField({ resolveIds, chosen, onChoose }: { resolveIds: () => Promise<string[]>; chosen: TicketPerson | null; onChoose: (person: TicketPerson | null) => void }) {
    const { value: people, failure, again } = useOnce(async () => ticketApi.followersOfMany(await resolveIds()));
    if (failure) return <ErrorState variant="inline" description={failure} onRetry={again} />;
    if (!people) return <Skeleton className="h-9 w-full" />;
    if (!people.length) return <p className="text-sm">Nobody follows these tickets.</p>;
    return (
        <div className="space-y-1.5">
            <Label htmlFor="bulk-ticket-follower">Follower</Label>
            <Select value={chosen?.id ?? ""} onValueChange={(id) => onChoose(people.find((entry) => entry.id === id) ?? null)}>
                <SelectTrigger id="bulk-ticket-follower" className="w-full"><SelectValue placeholder="Choose a person" /></SelectTrigger>
                <SelectContent>{people.map((entry) => <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>)}</SelectContent>
            </Select>
        </div>
    );
}
