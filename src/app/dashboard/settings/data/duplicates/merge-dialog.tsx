"use client";

import { useEffect, useState } from "react";
import { ArrowLeftRight, GitMerge } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate } from "@/lib/date-format";
import { formatMoney } from "@/lib/display/format";
import { statusDisplay } from "@/lib/display/status";
import { cn } from "@/lib/utils";
import type { MergeComparison } from "@/lib/repositories/dedupe-postgres";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { PhoneText } from "@/components/common/phone-text";
import { Skeleton } from "@/components/ui/skeleton";

const list = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

function FieldValue({ field, value }: { field: string; value: string | number | null }) {
    if (value === null) return <span className="text-muted-foreground">Empty</span>;
    if (/phone$/i.test(field)) return <PhoneText value={String(value)} className="flex flex-wrap gap-x-1 whitespace-normal wrap-anywhere [&>span]:ml-0" />;
    if (field === "amount") return <>{formatMoney(value)}</>;
    if (field === "expectedCloseDate") return <>{formatWorkspaceDate(String(value))}</>;
    if (field === "priority") return <>{statusDisplay("priority", String(value)).label}</>;
    return <span className="line-clamp-4">{String(value)}</span>;
}

// Two duplicates side by side: which record stays, and which value each differing field keeps
// (UI review 23 Dec 2026; merging used to decide this without showing it).
export function MergeDialog({ matchId, keepId, otherId, onClose, onMerged }: { matchId: string; keepId: string; otherId: string; onClose: () => void; onMerged: (keptId: string) => void }) {
    const [ids, setIds] = useState({ keep: keepId, other: otherId });
    const [comparison, setComparison] = useState<MergeComparison | null>(null);
    const [error, setError] = useState<string | null>(null);
    // Only the fields the person decided themselves; the rest follow the suggestion.
    const [chosen, setChosen] = useState<Record<string, string>>({});
    const [saving, setSaving] = useState(false);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        let current = true;
        setError(null);
        apiFetch<MergeComparison>(`/dedupe/matches/${matchId}/compare?keep=${encodeURIComponent(ids.keep)}&other=${encodeURIComponent(ids.other)}`)
            .then((result) => { if (current) setComparison(result); })
            .catch((caught: any) => { if (current) setError(caught?.message || "The records couldn't be compared."); });
        return () => { current = false; };
    }, [matchId, ids, attempt]);

    const canDismiss = useEditorDismissGuard(Object.keys(chosen).length > 0, saving);
    const requestClose = () => { if (canDismiss(requestClose)) onClose(); };
    // The answer on screen must be for the record that is kept now.
    const ready = !!comparison && comparison.records[0].id === ids.keep;
    const keepOf = (field: MergeComparison["fields"][number]) => (field.fixed || field.hidden ? field.keep : chosen[field.key] ?? field.keep);

    const merge = async () => {
        if (!comparison || !ready) return;
        setSaving(true);
        try {
            await apiFetch("/dedupe/merge", {
                method: "POST",
                body: JSON.stringify({
                    matchId, survivorId: ids.keep, loserId: ids.other,
                    // Everything shown, so what was on screen is what is saved.
                    keepFrom: Object.fromEntries(comparison.fields.filter((field) => !field.fixed && !field.hidden).map((field) => [field.key, keepOf(field)])),
                }),
            });
            toast.success("Records merged", { description: "You can undo this from the merge history." });
            onMerged(ids.keep);
        } catch (caught: any) {
            toast.error(caught?.message || "The records couldn't be merged");
        } finally {
            setSaving(false);
        }
    };

    const noun = comparison?.entityType === "CASE" ? "case" : comparison?.entityType === "OPPORTUNITY" ? "opportunity" : "lead";
    return (
        <StandardDialog
            open
            onClose={requestClose}
            title="Merge duplicates"
            subtitle="Choose the record to keep, then the value to keep for each field."
            icon={<GitMerge className="size-4" />}
            maxWidth="md"
            actions={
                <>
                    <Button variant="outline" onClick={requestClose} disabled={saving}>Cancel</Button>
                    <Button onClick={merge} disabled={!ready} isLoading={saving}>Merge into one {noun}</Button>
                </>
            }
        >
            {error ? <ErrorState variant="inline" description={error} onRetry={() => setAttempt((value) => value + 1)} /> : !comparison ? <Skeleton className="h-64 rounded-xl" /> : (
                <div className={cn("space-y-4", !ready && "opacity-60")} aria-busy={!ready}>
                    <div className="grid grid-cols-2 gap-2">
                        {comparison.records.map((record, index) => (
                            <div key={record.id} className={cn("min-w-0 rounded-xl border p-3", index === 0 && "border-primary bg-primary/5")}>
                                <p className="text-xs font-medium text-muted-foreground">{index === 0 ? "Stays" : "Merged into it"}</p>
                                <p className="break-words font-medium">{record.label}</p>
                                <p className="text-xs text-muted-foreground">Created {formatWorkspaceDate(record.createdAt)}</p>
                            </div>
                        ))}
                    </div>
                    <Button type="button" variant="outline" size="sm" disabled={!ready || saving} onClick={() => setIds(({ keep, other }) => ({ keep: other, other: keep }))}>
                        <ArrowLeftRight className="size-4" />Keep the other record instead
                    </Button>

                    {comparison.fields.length ? (
                        <div className="divide-y rounded-xl border">
                            {comparison.fields.map((field) => (
                                <div key={field.key} role="radiogroup" aria-label={`${field.label} to keep`} className="space-y-1.5 p-3">
                                    <p className="text-xs font-medium text-muted-foreground">{field.label}</p>
                                    {field.hidden ? <p className="text-sm text-muted-foreground">Hidden from you. The newer value is kept.</p> : (
                                        <div className="grid grid-cols-2 gap-2">
                                            {comparison.records.map((record) => {
                                                const kept = keepOf(field) === record.id;
                                                return (
                                                    <label key={record.id} className={cn("flex min-w-0 items-start gap-2 rounded-lg border p-2 text-sm has-focus-visible:ring-2 has-focus-visible:ring-ring", kept ? "border-primary bg-primary/5" : "text-muted-foreground", field.fixed ? "opacity-70" : "cursor-pointer hover:bg-muted")}>
                                                        <input type="radio" name={`merge-${field.key}`} className="mt-0.5 size-4 shrink-0 accent-primary outline-none" checked={kept} disabled={field.fixed || saving} onChange={() => setChosen((current) => ({ ...current, [field.key]: record.id }))} />
                                                        <span className="min-w-0 break-words"><FieldValue field={field.key} value={field.values[record.id]} /></span>
                                                    </label>
                                                );
                                            })}
                                        </div>
                                    )}
                                    {field.fixed ? <p className="text-xs text-muted-foreground">The two are of different types, so the record that stays keeps its own stage.</p> : null}
                                </div>
                            ))}
                        </div>
                    ) : <p className="text-sm text-muted-foreground">Both records have the same details.</p>}

                    <div className="space-y-1 text-sm text-muted-foreground">
                        {comparison.sameFields.length ? <p>The same in both: {list(comparison.sameFields.map((label) => label.toLowerCase()))}.</p> : null}
                        <p>{comparison.moves.length ? `${list(comparison.moves)} move to the record that stays.` : "The other record has nothing linked to it."}</p>
                        {comparison.entityType === "CASE" ? null : <p>Custom fields: the record that stays keeps its own, and takes the other&apos;s where it has none.</p>}
                        <p>You can undo a merge from the merge history.</p>
                    </div>
                </div>
            )}
        </StandardDialog>
    );
}
