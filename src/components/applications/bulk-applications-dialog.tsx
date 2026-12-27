"use client";

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { RecordPicker, type PickedRecord } from "@/components/common/record-picker";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api";
import { chunk } from "@/lib/bulk-selection";
import { formatCount } from "@/lib/display/format";
import type { BulkApplicationResult } from "@/lib/repositories/applications-postgres";

const count = (value: number) => `${formatCount(value)} ${value === 1 ? "application" : "applications"}`;
// A new stage starts the automations that wait for it before the answer comes, so fewer of those at a time.
const AT_ONCE = { owner: 50, stage: 10 };

/** One owner, or one stage, for the applications that are ticked. What was refused is listed with its reason. */
export function BulkApplicationsDialog({ kind, selected, resolveIds, stages, onClose, onDone }: {
    kind: "owner" | "stage"; selected: number; resolveIds: () => Promise<string[]>; stages: string[]; onClose: () => void; onDone: () => void;
}) {
    const [owner, setOwner] = useState<PickedRecord | null>(null);
    const [stage, setStage] = useState("");
    const [reason, setReason] = useState("");
    const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);
    const [result, setResult] = useState<BulkApplicationResult | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    // What is still to do and what was done, so that pressing the button again after a problem goes on from there.
    const left = useRef<string[] | null>(null);
    const total = useRef<BulkApplicationResult>({ changed: 0, same: 0, refused: [] });
    const busy = progress !== null;
    const close = () => { onClose(); if (total.current.changed) onDone(); };
    const ready = kind === "owner" ? Boolean(owner) : Boolean(stage) && reason.trim().length >= 3;
    const what = kind === "owner" ? "Change owner" : "Change stage";

    const run = async () => {
        setProblem(null);
        const { current: sum } = total;
        setProgress({ done: 0, of: left.current?.length ?? selected });
        try {
            const ids = left.current ??= await resolveIds();
            for (const part of chunk(ids, AT_ONCE[kind])) {
                const answer = await apiFetch<BulkApplicationResult>("/applications/bulk", { method: "POST", body: JSON.stringify({ ids: part, ...(kind === "owner" ? { ownerId: owner!.id } : { stageName: stage }), reason: reason.trim() || undefined }) });
                sum.changed += answer.changed;
                sum.same += answer.same;
                sum.refused.push(...answer.refused);
                left.current = left.current.slice(part.length);
                setProgress((now) => ({ done: (now?.done ?? 0) + part.length, of: ids.length }));
            }
            if (sum.changed) toast.success(`${count(sum.changed)} ${kind === "owner" ? `given to ${owner!.label}` : `moved to ${stage}`}`);
            if (sum.refused.length || !sum.changed) setResult({ ...sum });
            else close();
        } catch (error) {
            const why = error instanceof Error && error.message ? error.message : "The applications couldn't be changed.";
            setProblem(sum.changed ? `${count(sum.changed)} changed, then it stopped: ${why} Press the button again to go on with the other ${formatCount(left.current?.length ?? 0)}.` : why);
        } finally {
            setProgress(null);
        }
    };
    // The same reason only once, with the applications it is about.
    const reasons = useMemo(() => {
        const groups = new Map<string, Array<{ id: string; number: string | null }>>();
        for (const item of result?.refused ?? []) groups.set(item.reason, [...(groups.get(item.reason) ?? []), item]);
        return [...groups];
    }, [result]);

    return (
        <StandardDialog
            open onClose={close} title={result ? "Some applications weren't changed" : `${what} of ${count(selected)}`} maxWidth="xs"
            actions={result ? <Button onClick={close}>Close</Button> : <><Button variant="outline" onClick={close} disabled={busy}>Cancel</Button><Button onClick={run} disabled={!ready} isLoading={busy}>{progress && progress.done ? `${formatCount(progress.done)} of ${formatCount(progress.of)}` : what}</Button></>}
        >
            <UnsavedGuard dirty={false} pending={busy} />
            {result ? (
                <div className="space-y-3 text-sm" role="status">
                    <p>{result.changed ? `${count(result.changed)} changed. ` : ""}{result.same ? `${count(result.same)} ${kind === "owner" ? "already had this owner" : result.same === 1 ? "was already in this stage" : "were already in this stage"}. ` : ""}</p>
                    {reasons.map(([text, items]) => (
                        <div key={text} className="space-y-1 rounded-lg border px-3 py-2">
                            <p>{text}</p>
                            <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">{items.slice(0, 20).map((item) => (item.number ? <Link key={item.id} href={`/dashboard/applications/${item.id}`} className="hover:underline">{item.number}</Link> : null))}{items.length > 20 ? <span>and {formatCount(items.length - 20)} more</span> : null}</p>
                        </div>
                    ))}
                </div>
            ) : (
                <div className="space-y-4 pb-1">
                    {kind === "owner" ? (
                        <div className="space-y-1.5">
                            <Label htmlFor="bulk-application-owner">New owner</Label>
                            <RecordPicker id="bulk-application-owner" entity="user" value={owner?.id} allowClear={false} onChange={(_, record) => setOwner(record)} placeholder="Choose a person" />
                        </div>
                    ) : (
                        <div className="space-y-1.5">
                            <Label htmlFor="bulk-application-stage">New stage</Label>
                            <Select value={stage} onValueChange={setStage}>
                                <SelectTrigger id="bulk-application-stage" className="w-full"><SelectValue placeholder="Choose a stage" /></SelectTrigger>
                                <SelectContent>{stages.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}</SelectContent>
                            </Select>
                            <p className="text-xs text-muted-foreground">An application stays where it is when its program has no stage with this name, or when the stage asks for documents or eligibility that are missing.</p>
                        </div>
                    )}
                    <div className="space-y-1.5">
                        <Label htmlFor="bulk-application-reason">{kind === "owner" ? "Reason (optional)" : "Reason"}</Label>
                        <Textarea id="bulk-application-reason" rows={2} maxLength={2000} value={reason} onChange={(event) => setReason(event.target.value)} />
                    </div>
                    {problem ? <p role="alert" className="rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{problem}</p> : null}
                </div>
            )}
        </StandardDialog>
    );
}
