"use client";

import { useId, useRef, useState, type DragEvent } from "react";
import { AlertTriangle, Download, FileSpreadsheet, Upload, X } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatCount } from "@/lib/display/format";
import { formatBytes, MAX_FILE_BYTES, MODULE_NOUN, type ParsedCsvFile, type WizardModule } from "./import-mapping";

// Step 1: choose a CSV file (drop it on the box, or Choose file). Shows its name, rows and columns,
// or why it can't be used.
export function UploadStep({ module, file, error, reading, onFile, onClear, onDownloadSample }: {
    module: WizardModule;
    file: ParsedCsvFile | null;
    error: string | null;
    reading: boolean;
    onFile: (file: File) => void;
    onClear: () => void;
    onDownloadSample: () => void;
}) {
    const inputId = useId();
    const helpId = useId();
    const inputRef = useRef<HTMLInputElement>(null);
    const [dragging, setDragging] = useState(false);
    const noun = MODULE_NOUN[module];

    const onDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        setDragging(false);
        const dropped = event.dataTransfer.files?.[0];
        if (dropped) onFile(dropped);
    };

    return (
        <div className="min-w-0 space-y-4">
            <div>
                <h2 className="text-lg font-semibold">Upload a CSV file</h2>
                <p id={helpId} className="mt-1 text-sm text-muted-foreground">
                    The first row must hold the column names; every other row becomes one {noun.one}. Files up to {formatBytes(MAX_FILE_BYTES)}.
                    {" "}Exporting from Excel or Google Sheets? Choose “CSV” as the format.
                </p>
            </div>

            <div
                data-dropzone
                onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
                className={cn(
                    "flex min-w-0 flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed px-4 py-5 text-center transition-colors",
                    dragging ? "border-primary bg-primary/5" : "border-border",
                )}
            >
                <Upload className="size-8 text-muted-foreground" aria-hidden />
                <p className="text-sm">Drag a CSV file here, or</p>
                <input
                    ref={inputRef}
                    id={inputId}
                    type="file"
                    accept=".csv,text/csv"
                    className="sr-only"
                    aria-describedby={helpId}
                    onChange={(event) => {
                        const chosen = event.target.files?.[0];
                        if (chosen) onFile(chosen);
                        event.target.value = "";
                    }}
                />
                <Button type="button" variant="outline" disabled={reading} onClick={() => inputRef.current?.click()}>
                    {reading ? "Reading the file…" : file ? "Choose a different file" : "Choose file"}
                </Button>
                <label htmlFor={inputId} className="sr-only">CSV file to import</label>
            </div>

            {error ? (
                <Alert variant="destructive" role="alert">
                    <AlertTriangle />
                    <AlertDescription>{error}</AlertDescription>
                </Alert>
            ) : null}

            {file ? (
                <div data-file-summary className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg border bg-card p-3">
                    <FileSpreadsheet className="size-5 shrink-0 text-primary" aria-hidden />
                    <div className="min-w-0 flex-1">
                        <p className="break-all text-sm font-medium">{file.fileName}</p>
                        <p className="text-sm text-muted-foreground tabular-nums">
                            {formatCount(file.rows.length)} {file.rows.length === 1 ? "row" : "rows"} · {formatCount(file.headers.length)} {file.headers.length === 1 ? "column" : "columns"}
                        </p>
                    </div>
                    <Button type="button" variant="ghost" size="sm" onClick={onClear} aria-label={`Remove ${file.fileName}`}>
                        <X className="size-4" />
                        Remove
                    </Button>
                </div>
            ) : null}

            <p className="text-sm text-muted-foreground">
                Not sure about the format?{" "}
                <Button type="button" variant="link" className="h-auto p-0 align-baseline" onClick={onDownloadSample}>
                    <Download className="size-4" />
                    Download a sample {noun.one} CSV
                </Button>
            </p>
        </div>
    );
}
