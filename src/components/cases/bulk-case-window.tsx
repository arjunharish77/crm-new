"use client";

import { useEffect, useRef, useState } from "react";
import { BulkWindow, bulkCount } from "@/components/bulk-actions/bulk-window";
import { CASE_NONE } from "@/components/cases/case-list-url";
import { RecordPicker, type PickedRecord } from "@/components/common/record-picker";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api";
import { BULK_MOST, type BulkAnswer } from "@/lib/bulk-actions";

const NOUN = ["case", "cases"] as const;
// Automations that wait for a change run before the answer comes; the server also stops in time by itself.
const AT_ONCE = 50;

export type BulkCaseKind = "assign" | "take" | "status" | "priority" | "queue" | "type" | "note" | "pause" | "resume";
type Choice = { id: string; name: string };
export type BulkCaseChoices = { statuses: Array<Choice & { isClosedStatus?: boolean }>; priorities: Choice[]; queues: Choice[]; types: Choice[] };

const FIELD: Partial<Record<BulkCaseKind, { label: string; placeholder: string }>> = {
    status: { label: "New status", placeholder: "Choose a status" }, priority: { label: "New priority", placeholder: "Choose a priority" },
    queue: { label: "New queue", placeholder: "Choose a queue" }, type: { label: "New type", placeholder: "Choose a type" },
};

/** One change on all the ticked cases. */
export function BulkCaseWindow({ kind, selected: ticked, resolveIds, choices, seesAll, onClose, onDone }: {
    kind: BulkCaseKind; selected: number; resolveIds: () => Promise<string[]>; choices: BulkCaseChoices;
    /** An admin: a case never leaves their list by being given away. */
    seesAll: boolean;
    onClose: () => void; onDone: () => void;
}) {
    // As it was when the window opened, whatever happens to the list behind it.
    const [selected] = useState(ticked);
    const [owner, setOwner] = useState<PickedRecord | null>(null);
    const [text, setText] = useState("");
    const [chosen, setChosen] = useState("");
    // The same rows for the count of rating requests and for the change itself.
    const ids = useRef<Promise<string[]> | null>(null);
    const theIds = () => (ids.current ??= resolveIds().catch((error) => { ids.current = null; throw error; }));

    const options: Choice[] = kind === "status" ? choices.statuses : kind === "priority" ? choices.priorities : kind === "type" ? choices.types : [{ id: CASE_NONE, name: "No queue" }, ...choices.queues];
    const name = options.find((option) => option.id === chosen)?.name ?? "";
    const closes = kind === "status" && !!choices.statuses.find((status) => status.id === chosen)?.isClosedStatus;
    const many = bulkCount(selected, NOUN);
    const was = (words: string): [string, string] => [`was ${words}`, `were ${words}`];
    const words: Record<BulkCaseKind, { title: string; confirm: string; done: string; same: readonly [string, string]; values: () => Record<string, unknown>; ready: boolean; subtitle?: string }> = {
        assign: { title: `Assign ${many}`, confirm: owner ? `Assign to ${owner.label}` : "Assign", done: `assigned to ${owner?.label}`, same: was("already with this person"), values: () => ({ ownerId: owner!.id, reason: text.trim() }), ready: !!owner && !!text.trim(), subtitle: "The new owner gets one alert for all of them." },
        take: { title: `Take ${many} yourself`, confirm: "Take them", done: "assigned to you", same: was("already yours"), values: () => ({}), ready: true },
        status: { title: `Change the status of ${many}`, confirm: "Change status", done: `changed to ${name}`, same: ["already had this status", "already had this status"], values: () => ({ statusId: chosen }), ready: !!chosen },
        priority: { title: `Change the priority of ${many}`, confirm: "Change priority", done: `changed to ${name}`, same: ["already had this priority", "already had this priority"], values: () => ({ priorityId: chosen }), ready: !!chosen },
        queue: { title: `Change the queue of ${many}`, confirm: "Change queue", done: chosen === CASE_NONE ? "taken out of their queue" : `moved to ${name}`, same: chosen === CASE_NONE ? ["had no queue already", "had no queue already"] : was("already in this queue"), values: () => ({ queueId: chosen === CASE_NONE ? null : chosen }), ready: !!chosen },
        type: { title: `Change the type of ${many}`, confirm: "Change type", done: `changed to ${name}`, same: ["already had this type", "already had this type"], values: () => ({ typeId: chosen }), ready: !!chosen },
        note: { title: `Add a note to ${many}`, confirm: "Add note", done: "got the note", same: ["had this note already", "had this note already"], values: () => ({ body: text.trim() }), ready: !!text.trim(), subtitle: "The same internal note on each. Requesters never see it." },
        pause: { title: `Pause the deadline of ${many}`, confirm: "Pause deadline", done: "paused", same: was("already paused"), values: () => ({}), ready: true },
        resume: { title: `Resume the deadline of ${many}`, confirm: "Resume deadline", done: "resumed", same: ["wasn't paused", "weren't paused"], values: () => ({}), ready: true },
    };
    const now = words[kind];
    const mayLeave = !seesAll && (kind === "assign" || kind === "queue") ? "Cases you can't open any more afterwards leave your list." : null;
    const field = FIELD[kind];
    return (
        <BulkWindow
            title={now.title} subtitle={now.subtitle} confirm={now.confirm} noun={NOUN} selected={selected} resolveIds={theIds} perRequest={AT_ONCE} ready={now.ready} dirty={!!text.trim()}
            send={(part, runKey) => apiFetch<BulkAnswer>("/cases/bulk", { method: "POST", body: JSON.stringify({ ids: part, runKey, action: kind, ...now.values() }) })}
            doneWords={now.done} sameWords={now.same} href={(id) => `/dashboard/cases/${id}`} onClose={onClose} onDone={onDone}
        >
            {kind === "assign" ? (
                <div className="space-y-1.5">
                    <Label htmlFor="bulk-case-owner">New owner</Label>
                    <RecordPicker id="bulk-case-owner" entity="user" activeOnly value={owner?.id} allowClear={false} onChange={(_, record) => setOwner(record)} placeholder="Choose a person" />
                </div>
            ) : null}
            {field ? (
                <div className="space-y-1.5">
                    <Label htmlFor="bulk-case-choice">{field.label}</Label>
                    <Select value={chosen} onValueChange={setChosen}>
                        <SelectTrigger id="bulk-case-choice" className="w-full"><SelectValue placeholder={field.placeholder} /></SelectTrigger>
                        <SelectContent>{options.map((option) => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}</SelectContent>
                    </Select>
                    {closes ? <RatingRequests selected={selected} resolveIds={theIds} /> : null}
                </div>
            ) : null}
            {kind === "assign" || kind === "note" ? (
                <div className="space-y-1.5">
                    <Label htmlFor="bulk-case-text">{kind === "assign" ? "Reason" : "Internal note"}</Label>
                    <Textarea id="bulk-case-text" rows={kind === "note" ? 4 : 2} maxLength={kind === "note" ? 5000 : 1000} value={text} onChange={(event) => setText(event.target.value)} />
                </div>
            ) : null}
            {kind === "take" ? <p className="text-sm">You become the owner. Whoever has them now gets one alert.</p> : null}
            {kind === "pause" ? <p className="text-sm">Their deadlines stop counting until you resume them. A closed case, or one without a deadline, stays as it is.</p> : null}
            {kind === "resume" ? <p className="text-sm">Their deadlines count again, and move by the time they were paused.</p> : null}
            {mayLeave ? <p className="text-xs text-muted-foreground">{mayLeave}</p> : null}
        </BulkWindow>
    );
}

/** Closing a case asks the requester for a rating, so the person knows how many messages that can be. */
function RatingRequests({ selected, resolveIds }: { selected: number; resolveIds: () => Promise<string[]> }) {
    const [count, setCount] = useState<number | "failed" | null>(null);
    const ask = useRef(resolveIds);
    useEffect(() => {
        let stale = false;
        if (selected > BULK_MOST) { setCount("failed"); return; }
        ask.current().then((ids) => apiFetch<{ count: number }>("/cases/bulk/ratings", { method: "POST", body: JSON.stringify({ ids }) }))
            .then((answer) => { if (!stale) setCount(answer.count); }, () => { if (!stale) setCount("failed"); });
        return () => { stale = true; };
    }, [selected]);
    const words = count === null ? "Counting the rating requests…"
        : count === "failed" ? "Requesters with an email address or phone number may be asked to rate the help they got."
        : count === 0 ? "This closes them. Nobody is asked for a rating."
        : `This closes them. Up to ${count === 1 ? "1 requester" : `${count.toLocaleString("en-IN")} requesters`} may get a message asking to rate the help they got.`;
    return <p role="status" className={typeof count === "number" && count > 0 ? "rounded-md bg-status-warning px-3 py-2 text-xs text-status-warning-foreground" : "text-xs text-muted-foreground"}>{words}</p>;
}
