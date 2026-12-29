"use client";

import { useCallback, useRef, useState } from "react";
import { FileText, Loader2, Paperclip, X } from "lucide-react";
import { toast } from "sonner";
import { ticketApi, ticketFileUrl } from "@/components/internal-tickets/ticket-api";
import { IconButton } from "@/components/ui/icon-button";
import type { TicketFile } from "@/lib/internal-tickets/types";
import { ALLOWED_ATTACHMENT_EXTENSIONS, checkAttachment, MAX_ATTACHMENT_BYTES } from "@/lib/storage/attachment-policy";
import { cn } from "@/lib/utils";
import { fileSize } from "@/lib/whatsapp/files";

const MOST_FILES = 10;
const ACCEPT = ALLOWED_ATTACHMENT_EXTENSIONS.map((extension) => `.${extension}`).join(",");

export type AttachedFile = { id: string; filename: string; byteSize: number; uploading?: boolean };

const toBase64 = (file: File) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(new Error("The file couldn't be read."));
    reader.readAsDataURL(file);
});

/** Files for one message or question: each is uploaded as soon as it is chosen, and sent by its id. */
export function useTicketFiles(initial: AttachedFile[] = []) {
    const [files, setFiles] = useState<AttachedFile[]>(initial);
    const current = useRef(files);
    const change = useCallback((next: AttachedFile[]) => { current.current = next; setFiles(next); }, []);

    const add = useCallback(async (chosen: FileList | File[]) => {
        const list = Array.from(chosen);
        const room = MOST_FILES - current.current.length;
        if (list.length > room) toast.error(`Attach up to ${MOST_FILES} files.`);
        await Promise.all(list.slice(0, Math.max(0, room)).map(async (file) => {
            const check = checkAttachment(file.name, file.size);
            if (!check.ok) {
                toast.error(check.reason === "TOO_LARGE" ? `${file.name} is too big. Files can be up to ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB.` : check.reason === "EMPTY" ? `${file.name} is empty.` : `${file.name} can't be attached: this type of file isn't allowed.`);
                return;
            }
            const holding = `uploading-${crypto.randomUUID()}`;
            change([...current.current, { id: holding, filename: file.name, byteSize: file.size, uploading: true }]);
            try {
                const saved = await ticketApi.upload(file.name, await toBase64(file));
                // Taken away while it was uploading.
                if (!current.current.some((entry) => entry.id === holding)) { void ticketApi.removeFile(saved.id).catch(() => undefined); return; }
                change(current.current.map((entry) => (entry.id === holding ? { id: saved.id, filename: saved.filename, byteSize: saved.byteSize } : entry)));
            } catch (error) {
                change(current.current.filter((entry) => entry.id !== holding));
                toast.error((error as Error)?.message || `${file.name} couldn't be attached.`);
            }
        }));
    }, [change]);
    const remove = useCallback((id: string) => {
        const file = current.current.find((entry) => entry.id === id);
        change(current.current.filter((entry) => entry.id !== id));
        if (file && !file.uploading) void ticketApi.removeFile(id).catch(() => undefined);
    }, [change]);
    /** Forgets them without deleting: they were sent. */
    const clear = useCallback(() => change([]), [change]);
    const restore = useCallback((sent: AttachedFile[]) => change([...sent, ...current.current].slice(0, MOST_FILES)), [change]);

    return { files, add, remove, clear, restore, uploading: files.some((file) => file.uploading), ids: files.filter((file) => !file.uploading).map((file) => file.id) };
}

export function TicketFileButton({ onFiles, label = "Attach files", disabled }: { onFiles: (files: FileList) => void; label?: string; disabled?: boolean }) {
    const picker = useRef<HTMLInputElement>(null);
    return (
        <>
            <input ref={picker} type="file" multiple accept={ACCEPT} className="hidden" aria-label={label} tabIndex={-1} onChange={(event) => { if (event.target.files?.length) onFiles(event.target.files); event.target.value = ""; }} />
            <IconButton type="button" label={label} disabled={disabled} onClick={() => picker.current?.click()}><Paperclip className="size-4" /></IconButton>
        </>
    );
}

/** Attached files as small chips. Without `onRemove` each one is a link that downloads the file. */
export function TicketFileChips({ files, onRemove, className }: { files: ReadonlyArray<AttachedFile | TicketFile>; onRemove?: (id: string) => void; className?: string }) {
    if (!files.length) return null;
    return (
        <ul aria-label="Files" className={cn("flex min-w-0 flex-wrap gap-1.5", className)}>
            {files.map((file) => {
                const uploading = "uploading" in file && file.uploading;
                const inside = (
                    <>
                        {uploading ? <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden /> : <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                        <span className="min-w-0 truncate">{file.filename}</span>
                        <span className="shrink-0 text-muted-foreground">{uploading ? "Uploading" : fileSize(file.byteSize)}</span>
                    </>
                );
                const look = "flex h-7 max-w-60 items-center gap-1.5 rounded-md border bg-card px-2 text-xs";
                return (
                    <li key={file.id} className="min-w-0 max-w-full">
                        {onRemove ? (
                            <span className={cn(look, "pr-0.5")}>
                                {inside}
                                <button type="button" onClick={() => onRemove(file.id)} aria-label={`Remove ${file.filename}`} className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><X className="size-3.5" /></button>
                            </span>
                        ) : <a href={ticketFileUrl(file.id)} download className={cn(look, "hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring")}>{inside}</a>}
                    </li>
                );
            })}
        </ul>
    );
}
