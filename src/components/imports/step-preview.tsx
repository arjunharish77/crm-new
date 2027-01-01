"use client";

import { AlertTriangle, Info, Loader2, RefreshCw } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { formatCount } from "@/lib/display/format";
import type { ImportPreview } from "@/app/dashboard/settings/integrations/integrations-shared";
import { typedDateHint } from "@/lib/typed-date";
import { MODULE_NOUN, type DateColumnPreview, type WizardModule } from "./import-mapping";

function Stat({ label, value, tone }: { label: string; value: number; tone?: "warn" | "bad" }) {
    return (
        <div data-stat={label} className="min-w-0 rounded-lg border bg-card p-3">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className={`mt-1 text-xl font-semibold tabular-nums ${tone === "bad" && value > 0 ? "text-destructive" : ""}`}>{formatCount(value)}</dd>
        </div>
    );
}

// Step 4: the server's dry run (same mapping and duplicate check as the real import, nothing
// written): how many rows would be created, updated, skipped or fail, with sample row problems.
// `dates`: the columns mapped to a date, with their first values as they will be read (import-mapping.ts).
export function PreviewStep({ module, preview, dates = [], loading, error, onRetry, onEditMapping }: {
    module: WizardModule;
    preview: ImportPreview | null;
    dates?: DateColumnPreview[];
    loading: boolean;
    error: string | null;
    onRetry: () => void;
    onEditMapping: () => void;
}) {
    const noun = MODULE_NOUN[module];
    return (
        <div className="min-w-0 space-y-4" aria-busy={loading}>
            <div>
                <h2 className="text-lg font-semibold">Preview</h2>
                <p className="mt-1 text-sm text-muted-foreground">A dry run of every row: nothing has been saved yet.</p>
            </div>

            {loading ? (
                <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" aria-hidden />
                    Checking every row… Large files can take a minute.
                </p>
            ) : null}

            {error ? (
                <Alert variant="destructive" role="alert">
                    <AlertTriangle />
                    <AlertDescription>
                        <span>{error}</span>
                        <span className="mt-2 flex flex-wrap gap-2">
                            <Button type="button" size="sm" variant="outline" onClick={onRetry}><RefreshCw className="size-4" />Try again</Button>
                        </span>
                    </AlertDescription>
                </Alert>
            ) : null}

            {preview ? (
                <>
                    <dl className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4">
                        <Stat label="To create" value={preview.wouldCreate} />
                        <Stat label="To update" value={preview.wouldUpdate} />
                        <Stat label="To skip" value={preview.wouldSkip} />
                        <Stat label="With errors" value={preview.wouldFail} tone="bad" />
                    </dl>
                    <p className="text-sm text-muted-foreground tabular-nums">{formatCount(preview.total)} {preview.total === 1 ? "row" : "rows"} checked.</p>

                    {preview.isDestructive ? (
                        <Alert variant="destructive" data-needs-approval>
                            <AlertTriangle />
                            <AlertDescription>This import changes existing {noun.many}, so it will wait for an admin’s approval before it runs.</AlertDescription>
                        </Alert>
                    ) : null}

                    {preview.wouldCreate + preview.wouldUpdate === 0 ? (
                        <Alert variant="info">
                            <Info />
                            <AlertDescription>No rows would be created or updated. Check the mapping and duplicate settings before importing.</AlertDescription>
                        </Alert>
                    ) : null}

                    {(preview.failReasons?.length ?? 0) > 0 ? (
                        <div data-preview-reasons className="min-w-0">
                            <h3 className="text-sm font-medium">Why {formatCount(preview.wouldFail)} {preview.wouldFail === 1 ? "row" : "rows"} won’t be imported</h3>
                            <ul className="mt-2 space-y-1.5 rounded-lg border p-3 text-sm">
                                {preview.failReasons!.map((group) => (
                                    <li key={group.reason} className="break-words">
                                        <span className="font-medium tabular-nums">{formatCount(group.count)}</span> {group.count === 1 ? "row" : "rows"}: {group.reason}
                                        <span className="block text-xs text-muted-foreground">
                                            {group.count > group.examples.length ? "For example " : ""}{group.examples.map((item) => `row ${item.row}`).join(", ")}
                                            {group.examples[0] && group.examples[0].message !== group.reason ? `. Row ${group.examples[0].row}: ${group.examples[0].message}` : ""}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                            <p className="mt-2 text-xs text-muted-foreground">Row numbers count data rows (row 1 is the first row under the header). Fix the file, or the mapping, and preview again; the full list is in the row report after the import.</p>
                        </div>
                    ) : preview.sampleErrors.length > 0 ? (
                        <div data-preview-errors className="min-w-0">
                            <h3 className="text-sm font-medium">Rows that won’t be imported{preview.wouldFail > preview.sampleErrors.length ? ` (first ${preview.sampleErrors.length} of ${formatCount(preview.wouldFail)})` : ""}</h3>
                            <ul className="mt-2 space-y-1 rounded-lg border p-3 text-sm">
                                {preview.sampleErrors.map((item) => <li key={`e-${item.row}-${item.message}`} className="break-words"><span className="font-medium tabular-nums">Row {item.row}:</span> {item.message}</li>)}
                            </ul>
                            <p className="mt-2 text-xs text-muted-foreground">Row numbers count data rows (row 1 is the first row under the header). Fix the file, or the mapping, and preview again; the full list is in the row report after the import.</p>
                        </div>
                    ) : null}

                    {dates.length > 0 ? (
                        <div data-preview-dates className="min-w-0">
                            <h3 className="text-sm font-medium">How dates will be read</h3>
                            <ul className="mt-2 space-y-1.5 rounded-lg border p-3 text-sm">
                                {dates.map((column) => (
                                    <li key={column.header} className="break-words">
                                        <span className="font-medium">{column.label}</span> <span className="text-muted-foreground">(column “{column.header}”)</span>:{" "}
                                        {column.samples.map((sample, index) => (
                                            <span key={sample.typed} className={sample.read ? "tabular-nums" : "tabular-nums text-destructive"}>
                                                {index > 0 ? <span className="text-muted-foreground">; </span> : null}{sample.typed} → {sample.read ?? "can’t be read"}
                                            </span>
                                        ))}
                                        {column.refused > 0 ? (
                                            <span className="block text-xs text-destructive">
                                                {formatCount(column.refused)} {column.refused === 1 ? "value" : "values"} in this column can’t be read as a date. {typedDateHint()}
                                            </span>
                                        ) : null}
                                    </li>
                                ))}
                            </ul>
                            <p className="mt-2 text-xs text-muted-foreground">A date written in numbers is read day first, as the CRM shows dates: 05/01/2027 is 5 January 2027.</p>
                        </div>
                    ) : null}

                    {(preview.sampleWarnings?.length ?? 0) > 0 ? (
                        <div data-preview-warnings className="min-w-0">
                            <h3 className="text-sm font-medium">Warnings{preview.flagCellsSkipped ? ` (${formatCount(preview.flagCellsSkipped)} do-not-contact cells will be skipped)` : ""}{preview.phonesReadAsInternational ? ` (${formatCount(preview.phonesReadAsInternational)} phone numbers read as international)` : ""}</h3>
                            <ul className="mt-2 space-y-1 rounded-lg border p-3 text-sm">
                                {preview.sampleWarnings!.map((item) => <li key={`w-${item.row}-${item.message}`} className="break-words"><span className="font-medium tabular-nums">Row {item.row}:</span> {item.message}</li>)}
                            </ul>
                        </div>
                    ) : null}

                    <p className="text-sm">
                        Something looks wrong?{" "}
                        <Button type="button" variant="link" className="h-auto p-0 align-baseline" onClick={onEditMapping}>Go back and change the mapping</Button>
                    </p>
                </>
            ) : null}
        </div>
    );
}
