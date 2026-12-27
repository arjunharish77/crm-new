"use client";

import { useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { toast } from "sonner";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { StandardDialog } from "@/components/common/standard-dialog";
import { checkCsvFileMeta, checkCsvText } from "@/components/imports/import-mapping";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { formatCount } from "@/lib/display/format";
import type { ImportCheck } from "@/lib/server/targets/import";
import { downloadCsv } from "@/lib/table-download";

type Row = { email: string; target: string; period: string; number: string };
/** The names a column can have in the file, whatever its capitals. */
const COLUMNS: Record<keyof Row, string[]> = {
    email: ["email", "email id", "email address", "e-mail", "mail"],
    target: ["target", "target name", "name of target"],
    period: ["period", "week or month", "month", "week"],
    number: ["number", "target number", "amount", "value", "goal"],
};

/** The rows of the file, or what is wrong with its columns. */
export function rowsOfFile(headers: string[], rows: Record<string, string>[], needsTarget: boolean): Row[] | string {
    const plain = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");
    const column = (key: keyof Row) => COLUMNS[key].map((name) => headers.find((header) => plain(header) === name)).find(Boolean) ?? null;
    const [email, target, period, number] = [column("email"), column("target"), column("period"), column("number")];
    if (!email) return 'The file has no "email" column.';
    if (!number) return 'The file has no "number" column.';
    if (needsTarget && !target) return 'The file has no "target" column.';
    return rows.map((row) => ({ email: row[email] ?? "", target: target ? row[target] ?? "" : "", period: period ? row[period] ?? "" : "", number: row[number] ?? "" }));
}

const SHOWN = 200;

/** Numbers for many people from a CSV file: choose it, see what each row would set, then save. */
export function ImportNumbersDialog({ target, onClose, onSaved }: { target: { id: string; name: string } | null; onClose: () => void; onSaved: () => void }) {
    const box = useRef<HTMLInputElement>(null);
    const [file, setFile] = useState<{ name: string; rows: Row[]; lines: number[] } | null>(null);
    const [check, setCheck] = useState<ImportCheck | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [busy, setBusy] = useState<"check" | "save" | null>(null);
    const send = (rows: Row[], lines: number[], save: boolean) => apiFetch<ImportCheck>("/targets/import", { method: "POST", body: JSON.stringify({ rows, lines, ...(target ? { targetId: target.id } : {}), save }) });

    const choose = async (chosen: File) => {
        setProblem(null); setCheck(null); setFile(null);
        const wrong = checkCsvFileMeta(chosen.name, chosen.size);
        if (wrong) return setProblem(wrong);
        setBusy("check");
        try {
            const read = checkCsvText(chosen.name, await chosen.text());
            if (!read.ok) return setProblem(read.error);
            const rows = rowsOfFile(read.file.headers, read.file.rows, !target);
            if (typeof rows === "string") return setProblem(rows);
            setCheck(await send(rows, read.file.lines, false));
            setFile({ name: chosen.name, rows, lines: read.file.lines });
        } catch (error: any) {
            setProblem(error?.message || "The file couldn't be read.");
        } finally { setBusy(null); }
    };
    const save = async () => {
        if (!file) return;
        setBusy("save");
        try {
            const saved = await send(file.rows, file.lines, true);
            toast.success(`${formatCount(saved.ready)} ${saved.ready === 1 ? "number" : "numbers"} saved`, saved.problems ? { description: `${formatCount(saved.problems)} ${saved.problems === 1 ? "row was" : "rows were"} left out.` } : undefined);
            onSaved();
        } catch (error: any) {
            setProblem(error?.message || "The numbers couldn't be saved.");
            setBusy(null);
        }
    };
    const example = () => downloadCsv("Target numbers example", target
        ? [["email", "period", "number"], ["asha@example.com", "every month", "40"], ["ravi@example.com", "2027-01", "25"]]
        : [["email", "target", "period", "number"], ["asha@example.com", "Leads converted", "every month", "40"], ["ravi@example.com", "Leads converted", "2027-01", "25"], ["ravi@example.com", "Calls made", "every week", "200"]]);

    // Rows with a problem first: they are what has to be looked at.
    const rows = check ? [...check.rows].sort((a, b) => Number(!a.problem) - Number(!b.problem) || a.row - b.row) : [];
    return (
        <StandardDialog
            open onClose={onClose} title={target ? `Import numbers: ${target.name}` : "Import numbers"} maxWidth="md"
            actions={<><Button variant="outline" onClick={onClose} disabled={busy === "save"}>Cancel</Button><Button onClick={save} disabled={!check?.ready || busy === "check"} isLoading={busy === "save"}>{check?.ready ? `Save ${formatCount(check.ready)} ${check.ready === 1 ? "number" : "numbers"}` : "Save numbers"}</Button></>}
        >
            <UnsavedGuard dirty={false} pending={busy === "save"} />
            <div className="space-y-3 text-sm">
                <p className="text-muted-foreground">
                    A CSV file with the columns {target ? "" : <><strong className="font-medium text-foreground">target</strong>, </>}<strong className="font-medium text-foreground">email</strong>, <strong className="font-medium text-foreground">period</strong> and <strong className="font-medium text-foreground">number</strong>. The period is a month (2027-01), a date for its week (04/01/2027), &ldquo;every month&rdquo; or &ldquo;every week&rdquo;.
                </p>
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
                        <div className="max-h-80 overflow-auto rounded-lg border">
                            <Table>
                                <TableHeader><TableRow><TableHead className="text-right">Row</TableHead><TableHead>Person</TableHead>{target ? null : <TableHead>Target</TableHead>}<TableHead>Period</TableHead><TableHead className="text-right">Number</TableHead><TableHead>What happens</TableHead></TableRow></TableHeader>
                                <TableBody>
                                    {rows.slice(0, SHOWN).map((row) => (
                                        <TableRow key={row.row}>
                                            <TableCell className="text-right tabular-nums text-muted-foreground">{row.row}</TableCell>
                                            <TableCell><span className="block">{row.person ?? row.email}</span>{row.person ? <span className="block text-xs text-muted-foreground">{row.email}</span> : null}</TableCell>
                                            {target ? null : <TableCell>{row.target}</TableCell>}
                                            <TableCell>{row.period}</TableCell>
                                            <TableCell className="text-right tabular-nums">{row.number}</TableCell>
                                            <TableCell className="whitespace-normal">{row.problem ? <span className="text-destructive">{row.problem}</span> : row.before === null ? "New" : row.before === row.number ? "Stays the same" : `Was ${row.before}`}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                        {rows.length > SHOWN ? <p className="text-xs text-muted-foreground">The first {SHOWN} rows are shown; rows with a problem come first.</p> : null}
                    </div>
                ) : null}
            </div>
        </StandardDialog>
    );
}
