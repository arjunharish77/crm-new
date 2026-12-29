"use client";

import { useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { showBulkResult } from "@/lib/bulk-selection";
import { HANDOVER_KINDS, HANDOVER_LABELS, type HandoverCounts, type HandoverCursor, type HandoverKind, type HandoverStep } from "@/lib/user-handover";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/common/error-state";
import { RecordPicker, type PickedRecord } from "@/components/common/record-picker";
import { StandardDialog } from "@/components/common/standard-dialog";

/** Gives a person's leads and open work to someone else (ADM-3). */
export function HandOverDialog({ person, onClose, onDone }: { person: { id: string; name: string }; onClose: () => void; onDone: () => void }) {
    const [counts, setCounts] = useState<HandoverCounts | null>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [left, setLeft] = useState<HandoverKind[]>([]);
    const [to, setTo] = useState<PickedRecord | null>(null);
    const [progress, setProgress] = useState<number | null>(null);
    const running = useRef(false);
    const samePerson = to?.id === person.id;

    useEffect(() => {
        let current = true;
        setFailed(false);
        apiFetch<{ counts: HandoverCounts }>(`/admin/users/${person.id}/handover`)
            .then((answer) => { if (current) setCounts(answer.counts); })
            .catch(() => { if (current) setFailed(true); });
        return () => { current = false; };
    }, [person.id, attempt]);

    const present = HANDOVER_KINDS.filter((kind) => counts?.[kind]);
    const kinds = present.filter((kind) => !left.includes(kind));
    const total = kinds.reduce((sum, kind) => sum + (counts?.[kind] ?? 0), 0);

    const start = async () => {
        if (!to || samePerson || !kinds.length || running.current) return;
        running.current = true;
        setProgress(0);
        let moved = 0;
        let waiting = 0;
        let seen = 0;
        const failures: HandoverStep["failures"] = [];
        try {
            let cursor: HandoverCursor | null = null;
            do {
                const step: HandoverStep = await apiFetch<HandoverStep>(`/admin/users/${person.id}/handover`, { method: "POST", body: JSON.stringify({ newOwnerId: to.id, kinds, cursor }) });
                moved += step.moved;
                waiting += step.pendingApproval;
                failures.push(...step.failures);
                seen += step.moved + step.pendingApproval + step.failures.length;
                setProgress(seen);
                cursor = step.next;
            } while (cursor);
        } catch (error) {
            failures.push({ label: "It stopped before the end", reason: `${(error as Error)?.message || "the server didn't answer"}. Open this window again for the rest` });
        } finally {
            running.current = false;
        }
        showBulkResult({ done: `handed over to ${to.label}`, succeeded: moved, noun: ["record", "records"], failures, skipped: { count: waiting, why: "sent for approval" } });
        onDone();
    };

    const busy = progress !== null;
    return (
        <StandardDialog
            open
            onClose={() => { if (!running.current) onClose(); }}
            title={`Hand over ${person.name}'s records`}
            maxWidth="xs"
            actions={<>
                <Button variant="outline" disabled={busy} onClick={onClose}>{counts && !present.length ? "Close" : "Not now"}</Button>
                {present.length ? <Button disabled={!to || samePerson || !kinds.length} isLoading={busy} onClick={start}>{busy ? `${progress!.toLocaleString("en-IN")} of ${total.toLocaleString("en-IN")}` : "Hand over"}</Button> : null}
            </>}
        >
            {failed ? <ErrorState title="Couldn't count their records" onRetry={() => setAttempt((value) => value + 1)} />
                : !counts ? <div className="space-y-2" aria-busy="true"><Skeleton className="h-9" /><Skeleton className="h-24" /></div>
                    : !present.length ? <p className="text-sm text-muted-foreground">They have no leads and no open work.</p>
                        : (
                            <div className="space-y-4 pb-1">
                                <div className="space-y-1.5">
                                    <Label htmlFor="hand-over-to">New owner</Label>
                                    <RecordPicker id="hand-over-to" entity="user" activeOnly allowClear={false} disabled={busy} value={to?.id} invalid={samePerson} onChange={(_, record) => setTo(record)} placeholder="Choose a person" />
                                    {samePerson ? <p role="alert" className="text-xs text-destructive">These are {person.name}&apos;s own records. Choose someone else.</p> : null}
                                </div>
                                <fieldset className="space-y-2" disabled={busy}>
                                    <legend className="mb-1.5 text-sm font-medium">What to hand over</legend>
                                    {present.map((kind) => (
                                        <div key={kind} className="flex items-center gap-2">
                                            <Checkbox id={`hand-over-${kind}`} checked={!left.includes(kind)} onCheckedChange={(on) => setLeft((now) => on === true ? now.filter((item) => item !== kind) : [...now, kind])} />
                                            <Label htmlFor={`hand-over-${kind}`} className="font-normal">{counts[kind]!.toLocaleString("en-IN")} {HANDOVER_LABELS[kind][counts[kind] === 1 ? 0 : 1]}</Label>
                                        </div>
                                    ))}
                                </fieldset>
                                <p className="text-xs text-muted-foreground">Closed opportunities, cases and applications{counts.tickets === undefined ? "" : ", solved tickets"} and finished tasks stay with {person.name}, so past reports don&apos;t change.{counts.tickets === undefined ? "" : " Private tickets you can't open aren't counted here."}</p>
                            </div>
                        )}
        </StandardDialog>
    );
}
