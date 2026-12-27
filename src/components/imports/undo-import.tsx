"use client";

import { useState } from "react";
import { Undo2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { StandardDialog } from "@/components/common/standard-dialog";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { apiFetch } from "@/lib/api";
import { undoNotes, undoNoun, type UndoPlan, type UndoStep } from "@/lib/import-undo";

const reason = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

// "Undo import": counts first what would go and what stays, then moves what the import created to the
// recycle bin. A large import takes several requests; the window shows how far it is.
export function UndoImportButton({ jobId, onDone, variant = "ghost" }: { jobId: string; onDone: () => void; variant?: "ghost" | "outline" }) {
    const [open, setOpen] = useState(false);
    const [plan, setPlan] = useState<UndoPlan | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [removed, setRemoved] = useState<number | null>(null);
    const running = removed !== null;
    const path = `/integrations/csv/jobs/${encodeURIComponent(jobId)}/undo`;

    const start = async () => {
        setOpen(true);
        setPlan(null);
        setError(null);
        try {
            setPlan(await apiFetch<UndoPlan>(path));
        } catch (failure) {
            setError(reason(failure, "This import couldn't be checked. Try again."));
        }
    };

    const undo = async () => {
        if (!plan || running) return;
        setError(null);
        setRemoved(0);
        let total = 0;
        try {
            for (let from: number | null = 0; from !== null;) {
                const step: UndoStep = await apiFetch<UndoStep>(path, { method: "POST", body: JSON.stringify({ from }) });
                total += step.removed;
                setRemoved(total);
                from = step.next;
            }
            toast.success(`${undoNoun(plan.module, total)} moved to the recycle bin.`);
            setOpen(false);
        } catch (failure) {
            setError(`${total ? `${undoNoun(plan.module, total)} moved to the recycle bin, then it stopped. ` : ""}${reason(failure, "The import couldn't be undone.")}`);
            setPlan(null);
        } finally {
            setRemoved(null);
            if (total) onDone();
        }
    };

    const notes = plan ? undoNotes(plan) : [];
    return (
        <>
            <Button type="button" size="sm" variant={variant} onClick={start}>
                <Undo2 className="size-4" />
                Undo
            </Button>
            <StandardDialog
                open={open}
                onClose={() => setOpen(false)}
                title="Undo this import?"
                subtitle={plan?.fileName ?? undefined}
                maxWidth="xs"
                actions={
                    <>
                        <Button variant="outline" disabled={running} onClick={() => setOpen(false)}>{plan && !plan.remove ? "Close" : "Cancel"}</Button>
                        {plan?.remove ? (
                            <Button variant="destructive" disabled={running} onClick={undo}>{running ? "Undoing…" : `Delete ${undoNoun(plan.module, plan.remove)}`}</Button>
                        ) : null}
                    </>
                }
            >
                <UnsavedGuard dirty={false} pending={running} />
                <div className="space-y-3 text-sm" aria-live="polite">
                    {error ? <p role="alert" className="text-destructive">{error}</p> : null}
                    {!plan && !error ? <p className="text-muted-foreground">Checking what this import created…</p> : null}
                    {plan ? (
                        <>
                            <p>
                                {running ? `${undoNoun(plan.module, removed)} of ${undoNoun(plan.module, plan.remove)} moved. Keep this window open.`
                                    : plan.remove ? `${undoNoun(plan.module, plan.remove)} from this import ${plan.remove === 1 ? "goes" : "go"} to the recycle bin. You can restore ${plan.remove === 1 ? "it" : "them"} for 30 days.`
                                    : "There is nothing left to undo."}
                            </p>
                            {notes.length ? <ul className="list-disc space-y-1 pl-5 text-muted-foreground">{notes.map((note) => <li key={note}>{note}</li>)}</ul> : null}
                        </>
                    ) : null}
                </div>
            </StandardDialog>
        </>
    );
}
