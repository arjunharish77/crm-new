"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Undo2, Upload } from "lucide-react";
import { toast } from "sonner";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { useConfirm } from "@/components/common/dialogs-provider";
import { StandardDialog } from "@/components/common/standard-dialog";
import { checkCsvFileMeta, checkCsvText } from "@/components/imports/import-mapping";
import { NewOptionsList } from "@/components/imports/new-options-list";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { APPLICATION_IMPORT_UNDO_DAYS, applicationRowsOfFile, type ApplicationImportCheck, type ApplicationImportField, type ApplicationImportLine, type RecentApplicationImport } from "@/lib/application-import";
import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import { downloadCsv } from "@/lib/table-download";

const SHOWN = 200;
const count = (value: number) => `${formatCount(value)} ${value === 1 ? "application" : "applications"}`;
const reason = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);
const Name = ({ children }: { children: string }) => <strong className="font-medium text-foreground">{children}</strong>;

/** Applications from a CSV file: choose it, see what each row would create, then save. Earlier imports can be undone here. */
export function ImportApplicationsDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
    const box = useRef<HTMLInputElement>(null);
    const confirm = useConfirm();
    const [file, setFile] = useState<{ name: string; rows: ApplicationImportLine[]; lines: number[]; ignored: string[]; filled: string[] } | null>(null);
    const [fields, setFields] = useState<ApplicationImportField[]>([]);
    const [check, setCheck] = useState<ApplicationImportCheck | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [busy, setBusy] = useState<"check" | "save" | null>(null);
    const [recent, setRecent] = useState<RecentApplicationImport[]>([]);
    const [undoing, setUndoing] = useState<string | null>(null);
    const send = (rows: ApplicationImportLine[], lines: number[], fileName: string, save: boolean) => apiFetch<ApplicationImportCheck>("/applications/import", { method: "POST", body: JSON.stringify({ rows, lines, fileName, save }) });
    // Earlier imports are an extra: without them the window still works.
    const readRecent = useCallback(() => apiFetch<{ imports: RecentApplicationImport[]; fields: ApplicationImportField[] }>("/applications/import").then((answer) => { const own = answer.fields ?? []; setRecent(answer.imports); setFields(own); return own; }).catch(() => [] as ApplicationImportField[]), []);
    // A file chosen before the answer is here waits for it, or its columns for own fields would be passed over.
    const ownFields = useRef<Promise<ApplicationImportField[]> | null>(null);
    useEffect(() => { ownFields.current = readRecent(); }, [readRecent]);

    const choose = async (chosen: File) => {
        setProblem(null); setCheck(null); setFile(null);
        const wrong = checkCsvFileMeta(chosen.name, chosen.size);
        if (wrong) return setProblem(wrong);
        setBusy("check");
        try {
            const read = checkCsvText(chosen.name, await chosen.text());
            if (!read.ok) return setProblem(read.error);
            const found = applicationRowsOfFile(read.file.headers, read.file.rows, fields.length ? fields : await (ownFields.current ?? []));
            if (typeof found === "string") return setProblem(found);
            setCheck(await send(found.rows, read.file.lines, chosen.name, false));
            setFile({ name: chosen.name, lines: read.file.lines, ...found });
        } catch (error) {
            setProblem(reason(error, "The file couldn't be read."));
        } finally { setBusy(null); }
    };
    const save = async () => {
        if (!file) return;
        setProblem(null);
        setBusy("save");
        try {
            const saved = await send(file.rows, file.lines, file.name, true);
            toast.success(`${count(saved.ready)} imported`, saved.problems ? { description: `${formatCount(saved.problems)} ${saved.problems === 1 ? "row was" : "rows were"} left out.` } : undefined);
            onChanged();
            onClose();
        } catch (error) {
            setProblem(reason(error, "The applications couldn't be saved."));
            setBusy(null);
        }
    };
    const undo = async (item: RecentApplicationImport) => {
        const kept = item.created - item.canUndo;
        if (!await confirm({
            title: "Undo this import?",
            description: `${count(item.canUndo)} will be deleted for good.${kept > 0 ? ` ${formatCount(kept)} that somebody has worked on or deleted since ${kept === 1 ? "is" : "are"} left as ${kept === 1 ? "it is" : "they are"}.` : ""} The leads stay.`,
            confirmLabel: `Delete ${count(item.canUndo)}`,
            destructive: true,
        })) return;
        setUndoing(item.id);
        try {
            const done = await apiFetch<{ removed: number; kept: number }>(`/applications/import/${encodeURIComponent(item.id)}/undo`, { method: "POST" });
            toast.success(`${count(done.removed)} deleted`, done.kept ? { description: `${count(done.kept)} stayed: somebody has worked on them.` } : undefined);
            onChanged();
        } catch (error) {
            toast.error(reason(error, "The import couldn't be undone."));
        } finally {
            setUndoing(null);
            void readRecent();
        }
    };
    const example = () => downloadCsv("Applications example", [
        ["phone", "email", "program", "stage", "intake", "owner", "number", "created"],
        ["9876543210", "asha@example.com", "MBA", "", "July 2027", "", "", ""],
        ["", "ravi@example.com", "MBA", "Enrolled", "July 2026", "priya@example.com", "OLD-1042", "2026-06-30"],
    ]);

    // Rows with a problem first: they are what has to be looked at.
    const rows = check ? [...check.rows].sort((a, b) => Number(!a.problem) - Number(!b.problem) || a.row - b.row) : [];
    return (
        <StandardDialog
            open onClose={onClose} title="Import applications" maxWidth="lg"
            actions={<><Button variant="outline" onClick={onClose} disabled={busy === "save"}>Cancel</Button><Button onClick={save} disabled={!check?.ready || busy === "check"} isLoading={busy === "save"}>{check?.ready ? `Import ${count(check.ready)}` : "Import applications"}</Button></>}
        >
            <UnsavedGuard dirty={false} pending={busy === "save"} />
            <div className="space-y-3 text-sm">
                <div className="space-y-1 text-muted-foreground">
                    <p>A CSV file with one application in each row. It needs a <Name>program</Name>, and a <Name>phone</Name> or an <Name>email</Name> to find the lead, who must already be in the CRM.</p>
                    <p>You can also give the <Name>university</Name>, <Name>stage</Name>, <Name>course</Name>, <Name>intake</Name>, <Name>owner</Name> (their email), <Name>number</Name> (the old one, or leave it empty for a new one) and <Name>created</Name> (the date). Automations don&apos;t start for imported applications.</p>
                    {fields.length ? <p>Your own fields are filled by a column with the field&apos;s name: {fields.slice(0, 6).map((field) => field.label).join(", ")}{fields.length > 6 ? ` and ${fields.length - 6} more` : ""}.</p> : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <input ref={box} type="file" accept=".csv,.txt,text/csv" className="sr-only" tabIndex={-1} aria-label="CSV file" onChange={(event) => { const chosen = event.target.files?.[0]; event.target.value = ""; if (chosen) void choose(chosen); }} />
                    <Button variant="outline" onClick={() => box.current?.click()} isLoading={busy === "check"} disabled={busy === "save"}><Upload className="size-4" />{file ? "Choose another file" : "Choose file"}</Button>
                    <Button variant="ghost" onClick={example}><Download className="size-4" />Example file</Button>
                    {file ? <span className="min-w-0 truncate text-muted-foreground">{file.name}</span> : null}
                </div>
                {problem ? <p role="alert" className="rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2">{problem}</p> : null}
                {check ? (
                    <div className="space-y-2">
                        <p aria-live="polite"><strong className="font-medium">{formatCount(check.ready)} {check.ready === 1 ? "row is" : "rows are"} ready.</strong>{check.problems ? ` ${formatCount(check.problems)} ${check.problems === 1 ? "has a problem and is" : "have a problem and are"} left out.` : ""}</p>
                        {file?.filled.length ? <p className="text-xs text-muted-foreground">Your own fields in this file: {file.filled.join(", ")}.</p> : null}
                        {file?.ignored.length ? <p className="text-xs text-muted-foreground">Columns the CRM doesn&apos;t use: {file.ignored.slice(0, 8).join(", ")}{file.ignored.length > 8 ? ` and ${file.ignored.length - 8} more` : ""}.</p> : null}
                        <NewOptionsList fields={check.newOptions} />
                        <div className="max-h-80 overflow-auto rounded-lg border">
                            <Table>
                                <TableHeader><TableRow><TableHead className="text-right">Row</TableHead><TableHead>Applicant</TableHead><TableHead>Program</TableHead><TableHead>Owner</TableHead><TableHead>Number</TableHead><TableHead>What happens</TableHead></TableRow></TableHeader>
                                <TableBody>
                                    {rows.slice(0, SHOWN).map((row) => (
                                        <TableRow key={row.row}>
                                            <TableCell className="text-right tabular-nums text-muted-foreground">{row.row}</TableCell>
                                            <TableCell><span className="block">{row.applicant ?? row.contact}</span>{row.applicant ? <span className="block text-xs text-muted-foreground">{row.contact}</span> : null}</TableCell>
                                            <TableCell><span className="block">{row.program || "—"}</span><span className="block text-xs text-muted-foreground">{[row.stage, row.intake].filter(Boolean).join(" · ")}</span></TableCell>
                                            <TableCell>{row.owner || "—"}</TableCell>
                                            <TableCell>{row.number ?? <span className="text-muted-foreground">A new one</span>}</TableCell>
                                            <TableCell className="min-w-48 whitespace-normal">{row.problem ? <span className="text-destructive">{row.problem}</span> : <>Created{row.created ? ` on ${formatWorkspaceDate(row.created)}` : ""}{row.opportunity ? <span className="block text-xs text-muted-foreground">Linked to {row.opportunity}</span> : null}{row.fields ? <span className="block text-xs text-muted-foreground">{row.fields} of your own fields</span> : null}</>}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                        {rows.length > SHOWN ? <p className="text-xs text-muted-foreground">The first {SHOWN} rows are shown; rows with a problem come first.</p> : null}
                    </div>
                ) : recent.length ? (
                    <section aria-label="Earlier imports" className="space-y-1.5 border-t pt-3">
                        <h3 className="font-medium">Imports of the last {APPLICATION_IMPORT_UNDO_DAYS} days</h3>
                        <ul className="divide-y rounded-lg border">
                            {recent.map((item) => (
                                <li key={item.id} className="flex items-center justify-between gap-3 px-3 py-2">
                                    <span className="min-w-0"><span className="block truncate">{item.fileName || "A file"}</span><span className="block text-xs text-muted-foreground">{count(item.created)} · {formatWorkspaceDateTime(item.at)}{item.by ? ` · ${item.by}` : ""}</span></span>
                                    {item.canUndo ? <Button size="sm" variant="ghost" onClick={() => undo(item)} isLoading={undoing === item.id} disabled={undoing !== null || busy !== null}><Undo2 className="size-4" />Undo</Button> : <span className="shrink-0 text-xs text-muted-foreground">Nothing to undo</span>}
                                </li>
                            ))}
                        </ul>
                    </section>
                ) : null}
            </div>
        </StandardDialog>
    );
}
