"use client";

import { useCallback, useEffect, useState } from "react";
import { MailX, Plus } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { useAskText } from "@/components/common/dialogs-provider";
import { StatusBadge } from "@/components/common/status-badge";
import { TableSkeleton } from "@/components/common/skeletons";
import { formatWorkspaceDate } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

// Settings › Messaging & AI › Email, Suppression list tab (Communications P2 WP-H; a tab inside Email
// preferences until 24 Dec 2026): addresses that get no email from this workspace (addresses are masked by
// the API). Lifting one asks for a reason and is audited; nothing is deleted.
// UI audit 2026-12-16: MP-03 long addresses wrap, MP-04 workspace date format, StatusBadge.
// Settings standard (24 Dec 2026): a plain table, and "Add an address" opens a window.

type Suppression = { id: string; address: string; reason: string; source: string; note: string | null; expiresAt: string | null; createdAt: string; revokedAt: string | null; revokeReason: string | null };

const REASON_LABEL: Record<string, string> = { HARD_BOUNCE: "Hard bounce", COMPLAINT: "Complaint", MANUAL: "Manual", UNSUBSCRIBE: "Unsubscribed" };

export function SuppressionListPanel() {
    const askText = useAskText();
    const [suppressions, setSuppressions] = useState<Suppression[] | null>(null);
    const [nextCursor, setNextCursor] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(false);
    const [adding, setAdding] = useState(false);
    const [newSuppression, setNewSuppression] = useState({ address: "", note: "" });
    const [search, setSearch] = useState("");
    // The address the list is showing now (set by Find), so a reload keeps it.
    const [found, setFound] = useState("");

    const loadSuppressions = useCallback(async (cursor?: string | null, address?: string) => {
        const body = { state: "ALL", ...(cursor ? { cursor } : {}), ...(address ? { address } : {}) };
        const page = await apiFetch<{ rows: Suppression[]; nextCursor: string | null }>("/communications/preferences/suppressions/search", { method: "POST", body: JSON.stringify(body) });
        setSuppressions((current) => (cursor && current ? [...current, ...page.rows] : page.rows));
        setNextCursor(page.nextCursor);
    }, []);

    const load = useCallback(async (address = "") => {
        setFailed(false);
        try {
            await loadSuppressions(null, address || undefined);
        } catch {
            setFailed(true);
        }
    }, [loadSuppressions]);
    useEffect(() => { void load(); }, [load]);

    const run = async (work: () => Promise<unknown>, success: string) => {
        setBusy(true);
        try {
            await work();
            toast.success(success);
            await load(found);
            return true;
        } catch (caught: any) {
            toast.error(caught?.message || "That couldn't be saved");
            return false;
        } finally {
            setBusy(false);
        }
    };

    const revoke = async (row: Suppression) => {
        const reason = await askText({ title: `Lift the suppression for ${row.address}?`, description: row.reason === "HARD_BOUNCE" || row.reason === "COMPLAINT" ? "This address bounced or complained. Only lift it if you know the problem is fixed." : undefined, label: "Reason (kept in the audit history)", confirmLabel: "Lift suppression", required: true, destructive: true, validate: (value) => (value.trim().length < 3 ? "Give a reason." : null) });
        if (reason === null) return;
        await run(() => apiFetch(`/communications/preferences/suppressions/${encodeURIComponent(row.id)}/revoke`, { method: "POST", body: JSON.stringify({ reason }) }), "Suppression lifted");
    };
    const add = () => void run(() => apiFetch("/communications/preferences/suppressions", { method: "POST", body: JSON.stringify({ address: newSuppression.address, note: newSuppression.note || undefined }) }), "Address suppressed")
        .then((ok) => { if (ok) { setNewSuppression({ address: "", note: "" }); setAdding(false); } });
    const find = () => {
        const address = search.trim();
        setFound(address);
        void loadSuppressions(null, address || undefined).catch((caught: any) => toast.error(caught?.message || "Search failed"));
    };

    if (failed) return <ErrorState description="The suppression list couldn't be loaded." onRetry={() => void load(found)} />;

    const addButton = <Button type="button" size="sm" disabled={busy} onClick={() => { setNewSuppression({ address: "", note: "" }); setAdding(true); }}><Plus className="size-4" aria-hidden />Add an address</Button>;

    return (
        <div className="min-w-0 space-y-3">
            <p className="text-sm text-muted-foreground">Addresses that get no email from this workspace: bounces, complaints, unsubscribes and ones you add. Lifting one is recorded; nothing is deleted.</p>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <form className="flex min-w-0 gap-2" onSubmit={(event) => { event.preventDefault(); find(); }}>
                    <Input className="w-72 min-w-0 max-w-full" aria-label="Find an exact address" placeholder="Find an exact address" type="email" autoComplete="off" value={search} onChange={(event) => setSearch(event.target.value)} />
                    <Button type="submit" variant="outline">Find</Button>
                </form>
                {addButton}
            </div>
            {!suppressions ? (
                <TableSkeleton rows={4} columns={4} hasToolbar={false} />
            ) : suppressions.length === 0 ? (
                <EmptyState variant="inline" icon={<MailX />} kind={found ? "no-match" : "empty"} title={found ? "That address isn't suppressed" : "No suppressed addresses"} description={found ? undefined : "Bounces, complaints and unsubscribes are added here on their own."} />
            ) : (
                <Table data-phone-cards aria-label="Suppressed addresses">
                    <TableHeader>
                        <TableRow>
                            <TableHead>Address</TableHead>
                            <TableHead>Why</TableHead>
                            <TableHead>Added</TableHead>
                            <TableHead>Note</TableHead>
                            <TableHead><span className="sr-only">Actions</span></TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody autoPage={false}>
                        {suppressions.map((row) => (
                            <TableRow key={row.id}>
                                <TableCell className="whitespace-normal break-all font-mono">{row.address}</TableCell>
                                <TableCell><StatusBadge tone={row.revokedAt ? "neutral" : row.reason === "HARD_BOUNCE" || row.reason === "COMPLAINT" ? "danger" : "warning"} label={`${REASON_LABEL[row.reason] ?? row.reason}${row.revokedAt ? " (lifted)" : ""}`} /></TableCell>
                                <TableCell className="whitespace-nowrap text-muted-foreground">{formatWorkspaceDate(row.createdAt)}</TableCell>
                                <TableCell className="whitespace-normal break-words text-muted-foreground">
                                    {[row.note, row.expiresAt ? `Ends ${formatWorkspaceDate(row.expiresAt)}` : null, row.revokedAt ? `Lifted ${formatWorkspaceDate(row.revokedAt)}: ${row.revokeReason ?? ""}` : null].filter(Boolean).join(" · ")}
                                </TableCell>
                                <TableCell className="text-right">{!row.revokedAt ? <Button size="xs" variant="outline" disabled={busy} aria-label={`Lift the suppression for ${row.address}`} onClick={() => revoke(row)}>Lift…</Button> : null}</TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            )}
            {nextCursor ? <Button variant="outline" size="sm" onClick={() => void loadSuppressions(nextCursor, found || undefined)}>Show more</Button> : null}

            <StandardDialog open={adding} onClose={() => { if (!busy) setAdding(false); }} title="Add an address" subtitle="It gets no email from this workspace until someone lifts it." maxWidth="xs">
                <UnsavedGuard dirty={!!(newSuppression.address.trim() || newSuppression.note.trim())} pending={busy} />
                <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (newSuppression.address.trim()) add(); }}>
                    <div className="space-y-1.5"><Label htmlFor="suppress-address">Email address</Label><Input id="suppress-address" type="email" autoComplete="off" value={newSuppression.address} onChange={(event) => setNewSuppression({ ...newSuppression, address: event.target.value })} /></div>
                    <div className="space-y-1.5"><Label htmlFor="suppress-note">Note (optional)</Label><Input id="suppress-note" value={newSuppression.note} onChange={(event) => setNewSuppression({ ...newSuppression, note: event.target.value })} /></div>
                    <div className="flex flex-row-reverse flex-wrap gap-2">
                        <Button type="submit" disabled={busy || !newSuppression.address.trim()}>Suppress</Button>
                        <Button type="button" variant="outline" disabled={busy} onClick={() => setAdding(false)}>Cancel</Button>
                    </div>
                </form>
            </StandardDialog>
        </div>
    );
}
