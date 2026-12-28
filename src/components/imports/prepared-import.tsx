"use client";

import { useState } from "react";
import { ListChecks } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import type { ImportJob } from "@/app/dashboard/settings/integrations/integrations-shared";
import { apiFetch } from "@/lib/api";
import { formatCount } from "@/lib/display/format";

type PreparedRows = {
    columns: { field: string; label: string }[];
    hiddenColumns: number;
    /** Why it can't be started any more. Then no row has a result. */
    cannotStart?: string;
    rows: { row: number; isDuplicate: boolean; problem?: string; notes: string[]; values: string[] }[];
    check: { add: number; skip: number; fail: number };
};

const leads = (count: number) => `${formatCount(count)} ${count === 1 ? "lead" : "leads"}`;

/** "Prepared by Asha with Claude", or null for an import a person made themselves. */
export function preparedWords(job: ImportJob): string | null {
    return job.prepared ? `Prepared${job.preparedBy ? ` by ${job.preparedBy}` : ""} with ${job.prepared.app}, an AI app` : null;
}

/** What starting it would do, as counted when it was prepared. */
export function preparedOutcome(job: ImportJob): string | null {
    if (!job.prepared) return null;
    const { add, skip, fail } = job.prepared;
    return [`Would add ${leads(add)}`, ...(skip ? [`skip ${formatCount(skip)} already in the CRM or repeated`] : []), ...(fail ? [`leave out ${formatCount(fail)} that a duplicate rule refuses`] : [])].join(", ");
}

// An AI app prepared this import, so nobody has seen its rows in the CRM yet: they are shown here, checked
// again, and only here can it be started.
export function PreparedImportButton({ job, onStart }: { job: ImportJob; onStart: () => Promise<void> }) {
    const [open, setOpen] = useState(false);
    const [prepared, setPrepared] = useState<PreparedRows | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const show = async () => {
        setOpen(true);
        setPrepared(null);
        setError(null);
        try {
            setPrepared(await apiFetch<PreparedRows>(`/integrations/csv/jobs/${encodeURIComponent(job.id)}/rows`));
        } catch (failure) {
            setError(failure instanceof Error && failure.message ? failure.message : "The rows couldn't be read. Try again.");
        }
    };
    const start = async () => {
        setBusy(true);
        try {
            await onStart();
            setOpen(false);
        } finally {
            setBusy(false);
        }
    };

    const check = prepared && !prepared.cannotStart ? prepared.check : null;
    const toLookAt = prepared?.rows.filter((row) => row.notes.length).length ?? 0;
    return (
        <>
            <Button type="button" size="sm" variant="outline" onClick={show}>
                <ListChecks className="size-4" />
                Check rows
            </Button>
            <StandardDialog
                open={open}
                onClose={() => setOpen(false)}
                title="Check this import"
                subtitle={[job.filePath, preparedWords(job)].filter(Boolean).join(" · ")}
                maxWidth="md"
                actions={
                    <>
                        {check?.add ? <p className="min-w-0 text-xs text-muted-foreground sm:mr-auto sm:self-center">Starting it also runs this workspace&rsquo;s assignment rules and automations for these leads. They can send messages.</p> : null}
                        <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>Close</Button>
                        <Button disabled={busy || !check?.add} onClick={start}>{busy ? "Starting…" : check?.add ? `Start import of ${leads(check.add)}` : "Start import"}</Button>
                    </>
                }
            >
                <UnsavedGuard dirty={false} pending={busy} />
                <div className="space-y-3 text-sm">
                    <div aria-live="polite" className="space-y-1">
                        {error ? <p role="alert" className="text-destructive">{error}</p> : null}
                        {prepared?.cannotStart ? <p role="alert" className="text-destructive">{prepared.cannotStart}</p> : null}
                        {!prepared && !error ? <p className="text-muted-foreground">Checking the rows…</p> : null}
                        {check ? (
                            <p>
                                {`${check.add ? `Adds ${leads(check.add)}` : "Adds nothing"}. ${check.skip ? `Skips ${formatCount(check.skip)} already in the CRM or repeated. ` : ""}${check.fail ? `${formatCount(check.fail)} can't be imported. ` : ""}${toLookAt ? `${toLookAt === 1 ? "One row needs" : `${formatCount(toLookAt)} rows need`} a look: see Result. ` : ""}Existing leads don't change.`}
                            </p>
                        ) : null}
                    </div>
                    {prepared ? (
                        <>
                            <Alert variant="info">
                                <ListChecks />
                                <AlertDescription>An AI app cleaned this list. Compare a few rows with your own list before you start. It can&rsquo;t set who shouldn&rsquo;t be contacted: do that on the leads afterwards.</AlertDescription>
                            </Alert>
                            {prepared.hiddenColumns ? <p className="text-muted-foreground">{prepared.hiddenColumns === 1 ? "One column is hidden from you." : `${prepared.hiddenColumns} columns are hidden from you.`}</p> : null}
                            <div className="overflow-hidden rounded-lg border bg-card">
                                <Table>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Row</TableHead>
                                            <TableHead>Result</TableHead>
                                            {prepared.columns.map((column) => <TableHead key={column.field}>{column.label}</TableHead>)}
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {prepared.rows.map((row) => (
                                            <TableRow key={row.row}>
                                                <TableCell className="tabular-nums">{row.row}</TableCell>
                                                <TableCell className={row.problem ? "min-w-40 whitespace-normal text-destructive" : row.isDuplicate ? "whitespace-nowrap text-muted-foreground" : "whitespace-nowrap"}>
                                                    {prepared.cannotStart ? "—" : row.problem ? `Not imported: ${row.problem}` : row.isDuplicate ? "Skipped" : "Added"}
                                                    {row.notes.map((note) => <span key={note} className="block min-w-40 whitespace-normal text-xs text-status-warning-foreground">{note}</span>)}
                                                </TableCell>
                                                {row.values.map((value, index) => <TableCell key={prepared.columns[index].field}><span className="block max-w-64 truncate" title={value || undefined}>{value || "—"}</span></TableCell>)}
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                        </>
                    ) : null}
                </div>
            </StandardDialog>
        </>
    );
}
