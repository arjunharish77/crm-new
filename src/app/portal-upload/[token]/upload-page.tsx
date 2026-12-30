"use client";

import { useRef, useState } from "react";
import { CheckCircle2, Loader2, UploadCloud, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Line = { id: number; name: string; state: "WAITING" | "DONE" | "FAILED"; problem?: string };
const TAKES = ".png,.jpg,.jpeg,.webp,.gif,.woff,.woff2,.pdf";
const kindOf = (name: string) => (/\.woff2?$/i.test(name) ? "FONT" : /\.pdf$/i.test(name) ? "DOCUMENT" : "IMAGE");

export function UploadPage({ token }: { token: string }) {
    const [lines, setLines] = useState<Line[]>([]), [over, setOver] = useState(false), input = useRef<HTMLInputElement>(null), next = useRef(0), queue = useRef<Promise<void>>(Promise.resolve());
    const mark = (id: number, change: Partial<Line>) => setLines((now) => now.map((line) => (line.id === id ? { ...line, ...change } : line)));
    const send = async (file: File, id: number) => {
        const form = new FormData();
        form.append("file", file); form.append("kind", kindOf(file.name)); form.append("name", file.name.slice(0, 160));
        try {
            const response = await fetch(`/api/public/portal-upload/${encodeURIComponent(token)}`, { method: "POST", body: form, credentials: "omit" });
            const answer = await response.json().catch(() => null);
            mark(id, response.ok ? { state: "DONE" } : { state: "FAILED", problem: answer?.message ?? "This file couldn't be added." });
        } catch { mark(id, { state: "FAILED", problem: "The connection was lost. Try this file again." }); }
    };
    const add = (files: FileList | null) => {
        for (const file of [...(files ?? [])].slice(0, 40)) {
            const id = next.current++;
            setLines((now) => [...now, { id, name: file.name, state: "WAITING" }]);
            // One after another: the link counts each file.
            queue.current = queue.current.then(() => send(file, id));
        }
        if (input.current) input.current.value = "";
    };
    const done = lines.filter((line) => line.state === "DONE").length;
    return (
        <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-col justify-center gap-4 p-6">
            <div>
                <h1 className="text-lg font-semibold">Add files to the portal</h1>
                <p className="text-sm text-muted-foreground">Logos, photos, fonts and PDFs, up to 10 MB each. This link works for one hour and takes 40 files.</p>
            </div>
            <div
                className={cn("flex flex-col items-center gap-2 rounded-lg border border-dashed bg-card p-8 text-center", over && "border-primary bg-primary/5")}
                onDragOver={(event) => { event.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(event) => { event.preventDefault(); setOver(false); add(event.dataTransfer.files); }}
            >
                <UploadCloud className="size-6 text-muted-foreground" aria-hidden />
                <p className="text-sm">Drop files here, or</p>
                <Button type="button" size="sm" onClick={() => input.current?.click()}>Choose files</Button>
                <input ref={input} type="file" multiple accept={TAKES} aria-label="Choose files" className="sr-only" tabIndex={-1} onChange={(event) => add(event.target.files)} />
            </div>
            {lines.length ? (
                <ul className="divide-y rounded-lg border bg-card">
                    {lines.map((line) => (
                        <li key={line.id} className="flex items-start gap-2 px-3 py-2 text-sm">
                            {line.state === "DONE" ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-status-success-foreground" aria-hidden /> : line.state === "FAILED" ? <XCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden /> : <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />}
                            <span className="min-w-0 flex-1"><span className="block truncate" title={line.name}>{line.name}</span>{line.problem ? <span className="block text-xs text-destructive">{line.problem}</span> : null}</span>
                            <span className="sr-only">{line.state === "DONE" ? "Added" : line.state === "FAILED" ? "Not added" : "Being added"}</span>
                        </li>
                    ))}
                </ul>
            ) : null}
            <p className="text-sm text-muted-foreground" role="status">{done ? `${done === 1 ? "1 file is" : `${done} files are`} in the portal's file list. You can close this page.` : ""}</p>
        </main>
    );
}
