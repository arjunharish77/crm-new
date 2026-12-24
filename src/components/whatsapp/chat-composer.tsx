"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, LayoutTemplate, Mic, Paperclip, Search, SendHorizontal, X } from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { canRecord, VoiceRecorder } from "@/components/whatsapp/voice-recorder";
import { apiFetch } from "@/lib/api";
import type { ChatPage, ChatTemplate } from "@/lib/whatsapp/chat-types";
import { checkFile, FILE_ACCEPT, FILE_ERRORS, fileSize, MAX_CAPTION_LENGTH } from "@/lib/whatsapp/files";
import { MAX_TEXT_LENGTH } from "@/lib/whatsapp/rules";
import { missingTemplateValues, renderTemplate } from "@/lib/whatsapp/templates";

// What someone was writing stays with its chat while they look at another one. In memory only.
const drafts = new Map<string, string>();
const newKey = () => crypto.randomUUID();

// apiFetch speaks JSON only; a file goes as a form.
async function sendFile(chatId: string, file: File, values: Record<string, unknown>) {
    const form = new FormData();
    for (const [name, value] of Object.entries(values)) if (value) form.set(name, String(value));
    form.set("file", file);
    const response = await fetch(`/api/communications/whatsapp/chats/${chatId}/files`, { method: "POST", body: form }).catch(() => null);
    if (response?.ok) return;
    const answer = await response?.json().catch(() => null);
    throw new Error(answer?.code === "USER_MESSAGE" ? answer.message : response?.status === 413 ? FILE_ERRORS.FILE_TOO_LARGE : "The file couldn't be sent. Try again.");
}

/**
 * Sends one message after another, in the order they were written. A message that failed keeps its key,
 * so sending the same words again can't deliver them twice when only the answer was lost.
 */
function useSend(chatId: string) {
    const [waiting, setWaiting] = useState(0);
    const queue = useRef<Promise<unknown>>(Promise.resolve());
    const failedKeys = useRef(new Map<string, string>());
    const send = (message: Record<string, unknown>, file: File | null = null): Promise<boolean> => {
        const content = JSON.stringify(file ? { ...message, file: [file.name, file.size, file.lastModified] } : message);
        const idempotencyKey = failedKeys.current.get(content) ?? newKey();
        failedKeys.current.delete(content);
        setWaiting((current) => current + 1);
        const result = queue.current.then(async () => {
            try {
                if (file) await sendFile(chatId, file, { ...message, idempotencyKey });
                else await apiFetch(`/communications/whatsapp/chats/${chatId}/messages`, { method: "POST", body: JSON.stringify({ ...message, idempotencyKey }) });
                return true;
            } catch (error) {
                failedKeys.current.set(content, idempotencyKey);
                toast.error((error as Error)?.message || "The message couldn't be sent");
                return false;
            } finally {
                setWaiting((current) => current - 1);
            }
        });
        queue.current = result;
        return result;
    };
    return { sending: waiting > 0, send };
}

export type PendingMessage = { key: string; body: string };

export function ChatComposer({ page, replyTo, onPending, onDone }: {
    page: ChatPage; replyTo: string | null;
    /** Shown in the chat until the server's copy arrives. */
    onPending: (message: PendingMessage) => void;
    onDone: (key: string | null) => void;
}) {
    const chatId = page.chat.id;
    const [text, setText] = useState(() => drafts.get(chatId) ?? "");
    const [choosing, setChoosing] = useState(false);
    const [file, setFile] = useState<File | null>(null);
    const [recording, setRecording] = useState(false);
    const box = useRef<HTMLTextAreaElement>(null);
    const picker = useRef<HTMLInputElement>(null);
    const { send } = useSend(chatId);
    const write = (value: string) => { setText(value); if (value) drafts.set(chatId, value); else drafts.delete(chatId); };
    useEffect(() => { if (replyTo) box.current?.focus(); }, [replyTo]);

    const checked = file ? checkFile(file.name, file.size) : null;
    // WhatsApp shows no text with an audio file, so what is written goes as its own message after it.
    const noCaption = checked?.ok === true && checked.type.kind === "AUDIO";
    const limit = file && !noCaption ? MAX_CAPTION_LENGTH : MAX_TEXT_LENGTH;
    const over = text.trim().length - limit;
    const attach = (next: File | null | undefined) => {
        if (!next) return;
        const check = checkFile(next.name, next.size);
        if (!check.ok) { toast.error(FILE_ERRORS[check.code]); return; }
        setFile(next);
        box.current?.focus();
    };
    const sendText = async () => {
        if (over > 0 || (!file && !text.trim())) return;
        const body = text, sentFile = file, key = newKey();
        write("");
        setFile(null);
        box.current?.focus();
        onPending({ key, body: [sentFile?.name, body.trim()].filter(Boolean).join("\n") });
        const fileSent = !sentFile || (await send(noCaption ? { replyTo } : { caption: body, replyTo }, sentFile));
        const textSent = sentFile && !noCaption ? fileSent : !body.trim() || (fileSent && (await send({ kind: "TEXT", body, replyTo: sentFile ? null : replyTo })));
        // What couldn't be sent goes back in the box, before anything written since.
        if (!fileSent) setFile((current) => current ?? sentFile);
        if (!textSent) write([body, drafts.get(chatId)].filter(Boolean).join("\n"));
        onDone(key);
    };

    const sendVoice = async (voice: File) => {
        const key = newKey();
        onPending({ key, body: "Voice message" });
        const sent = await send({ voice: true, replyTo }, voice);
        onDone(key);
        return sent;
    };

    if (choosing) return <TemplatePicker page={page} onBack={() => setChoosing(false)} onDone={(sent) => { if (sent) setChoosing(false); onDone(null); }} />;
    // Both refusals say the same thing when nothing can be sent (a lead marked Do not WhatsApp).
    if (!page.canText && !page.canTemplate) return <p className="border-t px-4 py-3 text-sm text-muted-foreground">{page.templateRefusal}</p>;
    if (!page.canText) {
        return (
            <div className="space-y-2 border-t px-4 py-3">
                <p className="text-sm text-muted-foreground">{page.chat.window.closesAt ? "The 24-hour reply time is over. Send a template; when they answer, you can write freely again." : "Start with a template. When they answer, you can write freely for 24 hours."}</p>
                <Button className="w-full" onClick={() => setChoosing(true)}><LayoutTemplate className="size-4" aria-hidden />Choose a template</Button>
            </div>
        );
    }
    if (recording) return <div className="border-t p-2"><VoiceRecorder onSend={sendVoice} onClose={() => { setRecording(false); requestAnimationFrame(() => box.current?.focus()); }} /></div>;
    return (
        <div
            className="border-t p-2" onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
            onDrop={(event) => { if (event.dataTransfer.files.length) { event.preventDefault(); attach(event.dataTransfer.files[0]); } }}
        >
            {file ? (
                <div className="mb-1 flex items-center gap-2 rounded-md bg-muted py-1 pl-3 pr-1 text-sm">
                    <Paperclip className="size-4 shrink-0 text-muted-foreground" aria-hidden /><span className="min-w-0 flex-1 truncate">{file.name}</span><span className="shrink-0 text-xs text-muted-foreground">{fileSize(file.size)}</span>
                    <IconButton label="Remove the file" onClick={() => setFile(null)}><X className="size-4" /></IconButton>
                </div>
            ) : null}
            <input ref={picker} type="file" accept={FILE_ACCEPT} className="hidden" aria-label="File to send" onChange={(event) => { attach(event.target.files?.[0]); event.target.value = ""; }} />
            <div className="flex items-end gap-1">
                <IconButton label={page.canTemplate ? "Send a template" : page.templateRefusal ?? "Templates can't be sent"} aria-disabled={!page.canTemplate || undefined} className={page.canTemplate ? undefined : "opacity-50"} onClick={() => (page.canTemplate ? setChoosing(true) : toast.info(page.templateRefusal))}><LayoutTemplate className="size-4" /></IconButton>
                <IconButton label="Attach a file" onClick={() => picker.current?.click()}><Paperclip className="size-4" /></IconButton>
                <Textarea
                    ref={box} value={text} rows={1} aria-label="Message" placeholder={file && !noCaption ? "Add a caption" : "Write a message"} aria-invalid={over > 0 || undefined} aria-describedby={over > 0 ? "whatsapp-too-long" : undefined}
                    onPaste={(event) => { const pasted = event.clipboardData.files[0]; if (pasted) { event.preventDefault(); attach(pasted); } }}
                    className="max-h-32 min-h-9 resize-none py-1.5" onChange={(event) => write(event.target.value)}
                    onKeyDown={(event) => {
                        // Enter sends with a keyboard. On a phone it makes a new line, and a word still being composed isn't finished.
                        if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || window.matchMedia("(pointer: coarse)").matches) return;
                        event.preventDefault();
                        void sendText();
                    }}
                />
                {text.trim() || file
                    ? <IconButton label="Send" variant="default" disabled={over > 0} onClick={() => void sendText()}><SendHorizontal className="size-4" /></IconButton>
                    : <IconButton label="Record a voice message" variant="default" onClick={() => (canRecord() ? setRecording(true) : toast.info("This browser can't record. Use a current version of Chrome, Edge, Safari or Firefox."))}><Mic className="size-4" /></IconButton>}
            </div>
            {over > 0 ? <p id="whatsapp-too-long" className="px-1 pt-1 text-xs text-destructive">Too long by {over.toLocaleString("en-IN")} characters.</p> : null}
        </div>
    );
}

function TemplatePicker({ page, onBack, onDone }: { page: ChatPage; onBack: () => void; onDone: (sent: boolean) => void }) {
    const { chat } = page;
    const [templates, setTemplates] = useState<ChatTemplate[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [term, setTerm] = useState("");
    const [chosen, setChosen] = useState<ChatTemplate | null>(null);
    const [values, setValues] = useState<Record<string, string>>({});
    const { sending, send } = useSend(chat.id);
    const numberId = chat.number.id, leadId = chat.leadId;
    useEffect(() => {
        let stale = false;
        setFailed(false);
        apiFetch<{ templates: ChatTemplate[] }>(`/communications/whatsapp/templates?${new URLSearchParams({ numberId, ...(leadId ? { leadId } : {}) })}`)
            .then((result) => { if (!stale) setTemplates(result.templates); }, () => { if (!stale) setFailed(true); });
        return () => { stale = true; };
    }, [numberId, leadId, attempt]);

    if (chosen) {
        const missing = missingTemplateValues(chosen.components, values);
        return (
            <form className="flex max-h-[80%] flex-col border-t" onSubmit={(event) => { event.preventDefault(); if (!sending && !missing.length) void send({ kind: "TEMPLATE", templateId: chosen.id, values: Object.fromEntries(chosen.fields.map((field) => [field.key, values[field.key] ?? ""])) }).then(onDone); }}>
                <PickerHead title={templateTitle(chosen.name)} onBack={() => setChosen(null)} backLabel="All templates" />
                <div className="min-h-0 space-y-3 overflow-y-auto px-4 pb-3">
                    <TemplatePreview template={chosen} values={values} />
                    {chosen.fields.map((field) => (
                        <div key={field.key} className="space-y-1">
                            <Label htmlFor={`whatsapp-${field.key}`}>{field.label.charAt(0).toUpperCase() + field.label.slice(1)}</Label>
                            <Input id={`whatsapp-${field.key}`} value={values[field.key] ?? ""} maxLength={1024} onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))} />
                        </div>
                    ))}
                </div>
                <div className="border-t p-3"><Button type="submit" className="w-full" disabled={sending || missing.length > 0}>{sending ? "Sending…" : missing.length ? "Fill in every blank to send" : "Send template"}</Button></div>
            </form>
        );
    }
    const needle = term.trim().toLowerCase();
    const shown = (templates ?? []).filter((template) => !needle || `${templateTitle(template.name)} ${template.name} ${renderTemplate(template.components, {}).body}`.toLowerCase().includes(needle));
    return (
        <div className="flex max-h-[70%] min-h-64 flex-col border-t">
            <PickerHead title="Choose a template" onBack={onBack} backLabel="Back to the message" />
            {templates && templates.length > 5 ? (
                <div className="relative px-4 pb-2">
                    <Search className="pointer-events-none absolute left-6.5 top-2.5 size-4 text-muted-foreground" aria-hidden />
                    <Input type="search" value={term} onChange={(event) => setTerm(event.target.value)} aria-label="Search templates" placeholder="Search templates" className="pl-8" />
                </div>
            ) : null}
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
                {failed ? <div className="p-2"><ErrorState variant="inline" title="Templates couldn't be loaded" onRetry={() => setAttempt((current) => current + 1)} /></div>
                    : !templates ? <div className="space-y-2 p-2" aria-hidden><Skeleton className="h-12 w-full" /><Skeleton className="h-12 w-full" /></div>
                    : !shown.length ? <p className="p-4 text-center text-sm text-muted-foreground">{templates.length ? "No template matches." : "There are no approved templates for this number yet. Ask a workspace admin to add one."}</p>
                    : <ul>{shown.map((template) => (
                        <li key={template.id}>
                            <button type="button" onClick={() => { setValues(template.values); setChosen(template); }} className="w-full rounded-md px-2 py-2 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                                <span className="flex items-baseline justify-between gap-2"><span className="min-w-0 truncate text-sm font-medium">{templateTitle(template.name)}</span><span className="shrink-0 text-xs text-muted-foreground">{template.language}</span></span>
                                <span className="line-clamp-2 text-xs text-muted-foreground">{renderTemplate(template.components, template.values).body}</span>
                            </button>
                        </li>
                    ))}</ul>}
            </div>
        </div>
    );
}

function PickerHead({ title, onBack, backLabel }: { title: string; onBack: () => void; backLabel: string }) {
    return <div className="flex items-center gap-1 px-2 py-2"><IconButton type="button" label={backLabel} onClick={onBack}><ArrowLeft className="size-4" /></IconButton><h3 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h3></div>;
}

/** "fee_reminder_2" as people read it. */
export const templateTitle = (name: string) => { const words = name.replace(/_+/g, " ").trim(); return words.charAt(0).toUpperCase() + words.slice(1); };

export function TemplatePreview({ template, values }: { template: Pick<ChatTemplate, "components">; values: Record<string, string> }) {
    const text = renderTemplate(template.components, values);
    return (
        <div className="space-y-1 rounded-lg bg-primary/10 px-3 py-2 text-sm" aria-label="Preview" role="group">
            {text.header ? <p className="break-words font-semibold">{text.header}</p> : null}
            <p className="whitespace-pre-wrap break-words">{text.body}</p>
            {text.footer ? <p className="text-xs text-muted-foreground">{text.footer}</p> : null}
            {text.buttons.length ? <ul className="flex flex-wrap gap-1 pt-1">{text.buttons.map((button, index) => <li key={index} className="rounded-md border bg-card px-2 py-0.5 text-xs">{button}</li>)}</ul> : null}
        </div>
    );
}
