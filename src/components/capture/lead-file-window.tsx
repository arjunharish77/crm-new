"use client";

import { useRef, useState } from "react";
import { FileUp } from "lucide-react";
import { useConfirm } from "@/components/common/dialogs-provider";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { FileProblem, readLeadFile, templateCsv, type LeadFile } from "@/lib/capture/read-file";
import { endOfPart, MOST_ROWS } from "@/lib/capture/sources";
import { words } from "./shared";

export type Ask = <T>(path: string, body: unknown) => Promise<T>;
type Matched = { column: string; goesTo: string | null; leftOut: boolean };
type Sent = { fileName: string; total: number };

function Guard({ dirty, pending }: { dirty: boolean; pending: boolean }) { useEditorDismissGuard(dirty, pending); return null; }
const count = (value: number, one: string, many: string) => `${value.toLocaleString("en-IN")} ${value === 1 ? one : many}`;

/**
 * Sends the leads of an Excel or CSV file: choose it, see where each column goes, send. The same window for the agency on
 * its own page and for the workspace's people; `ask` is how each of them talks to the server.
 */
export function LeadFileWindow({ ask, sent, template, onClose, onSent }: { ask: Ask; sent: Sent[]; template: string[]; onClose: () => void; onSent: () => void }) {
    const confirm = useConfirm(), input = useRef<HTMLInputElement>(null);
    const [file, setFile] = useState<LeadFile | null>(null), [columns, setColumns] = useState<Matched[]>([]), [reading, setReading] = useState(false), [failure, setFailure] = useState<string | null>(null);
    // Where the sending stands: after a broken connection it goes on from there.
    const [at, setAt] = useState<{ id: string; next: number } | null>(null), [sending, setSending] = useState(false);

    const choose = async (chosen: File | undefined) => {
        if (!chosen) return;
        setReading(true); setFailure(null); setFile(null); setAt(null);
        try {
            const read = await readLeadFile(chosen);
            if (read.rows.length > MOST_ROWS) throw new FileProblem(`This file has ${count(read.rows.length, "row", "rows")}. At most ${MOST_ROWS.toLocaleString("en-IN")} can be sent at once, so split it.`);
            const { columns: matched } = await ask<{ columns: Matched[] }>("columns", { columns: read.columns });
            setColumns(matched); setFile(read);
        } catch (error) { setFailure(words(error, "The file couldn't be read.")); } finally { setReading(false); if (input.current) input.current.value = ""; }
    };
    const start = async () => {
        if (!file || sending) return;
        if (!at && sent.some((item) => item.fileName === file.fileName && item.total === file.rows.length) && !(await confirm({ title: "Send this file again?", description: "A file with this name and as many rows was sent before. People who are there already aren't added twice, but each of them is noted as having come in again.", confirmLabel: "Send it again" }))) return;
        setSending(true); setFailure(null);
        let now = at;
        try {
            if (!now) { now = { id: (await ask<{ id: string }>("uploads", { fileName: file.fileName, total: file.rows.length, columns: file.columns })).id, next: 0 }; setAt(now); }
            while (now.next < file.rows.length) {
                const until: number = endOfPart(file.rows, now.next);
                await ask(`uploads/${now.id}`, { rows: file.rows.slice(now.next, until), last: until === file.rows.length });
                now = { ...now, next: until }; setAt(now);
            }
            onSent();
        } catch (error) { setFailure(words(error, "The connection broke off. Press “Go on” to send the rest.")); setSending(false); }
    };
    const download = () => {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([templateCsv(template)], { type: "text/csv" })); link.download = "leads-template.csv"; link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    };
    const unused = columns.filter((item) => !item.goesTo && !item.leftOut).length, share = file && at ? Math.round((at.next / file.rows.length) * 100) : 0;
    return (
        <StandardDialog open onClose={onClose} title="Upload leads" subtitle="An Excel or CSV file with one person in each row." actions={<>
            <Button variant="outline" onClick={onClose} disabled={sending}>Cancel</Button>
            <Button onClick={() => void start()} isLoading={sending} disabled={!file}>{at && !sending ? "Go on" : file ? `Send ${count(file.rows.length, "lead", "leads")}` : "Send leads"}</Button>
        </>}>
            <Guard dirty={!!file} pending={sending} />
            <div className="space-y-3">
                <input ref={input} type="file" accept=".xlsx,.csv" className="sr-only" tabIndex={-1} aria-label="File with leads" onChange={(event) => void choose(event.target.files?.[0])} />
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed p-3" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); if (!sending) void choose(event.dataTransfer.files[0]); }}>
                    <Button type="button" variant="outline" onClick={() => input.current?.click()} isLoading={reading} disabled={sending}><FileUp className="size-4" aria-hidden />{file ? "Choose another file" : "Choose file"}</Button>
                    <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{file ? `${file.fileName}, ${count(file.rows.length, "row", "rows")}` : "or drop it here"}</span>
                    <Button type="button" variant="link" className="px-1" onClick={download}>Download a template</Button>
                </div>
                {file ? (
                    <>
                        <div className="max-h-[45dvh] overflow-auto rounded-lg border">
                            <Table>
                                <TableHeader><TableRow><TableHead>Column in the file</TableHead><TableHead>First row</TableHead><TableHead>Goes to</TableHead></TableRow></TableHeader>
                                <TableBody>
                                    {columns.map((item) => (
                                        <TableRow key={item.column}>
                                            <TableCell className="max-w-40 truncate font-medium" title={item.column}>{item.column}</TableCell>
                                            <TableCell className="max-w-40 truncate text-muted-foreground">{file.rows[0]?.values[item.column] ?? "—"}</TableCell>
                                            <TableCell className={item.goesTo ? "" : "text-muted-foreground"}>{item.goesTo ?? (item.leftOut ? "Left out" : "Not used")}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                        {unused ? <p className="text-xs text-muted-foreground">{count(unused, "column isn't", "columns aren't")} used, because the CRM has no field with that name.</p> : null}
                    </>
                ) : null}
                {sending && at ? <div role="progressbar" aria-label="Sending" aria-valuenow={share} aria-valuemin={0} aria-valuemax={100} className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary transition-[width]" style={{ width: `${share}%` }} /></div> : null}
                {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : null}
            </div>
        </StandardDialog>
    );
}
