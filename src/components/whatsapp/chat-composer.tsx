"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, LayoutTemplate, Lock, Mic, Paperclip, Search, SendHorizontal, X } from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { OfferEndInputs, PlaceInputs } from "@/components/whatsapp/blank-inputs";
import { useChatOpportunity } from "@/components/whatsapp/chat-about";
import { TemplateBubble } from "@/components/whatsapp/template-parts";
import { canRecord, VoiceRecorder } from "@/components/whatsapp/voice-recorder";
import { apiFetch } from "@/lib/api";
import { NEEDS_SETUP_NOTE } from "@/lib/whatsapp/blanks";
import { templateTitle, type ChatPage, type ChatTemplate, type ChatTemplateForm } from "@/lib/whatsapp/chat-types";
import { checkFile, FILE_ACCEPT, FILE_ERRORS, fileSize, HEADER_FILE_HELP, headerAccept, headerFileFits, MAX_CAPTION_LENGTH } from "@/lib/whatsapp/files";
import { MAX_TEXT_LENGTH } from "@/lib/whatsapp/rules";
import { expiryWords, locationValue, missingTemplateValues, renderTemplate } from "@/lib/whatsapp/templates";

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

// A template with a file the person chose for its heading (W15): the message as JSON text and each file by its blank.
async function sendTemplateFiles(chatId: string, message: Record<string, unknown>, uploads: Record<string, File>) {
    const form = new FormData();
    form.set("message", JSON.stringify(message));
    for (const [blank, file] of Object.entries(uploads)) form.set(`file:${blank}`, file);
    const response = await fetch(`/api/communications/whatsapp/chats/${chatId}/messages`, { method: "POST", body: form }).catch(() => null);
    if (response?.ok) return;
    const answer = await response?.json().catch(() => null);
    throw new Error(answer?.code === "USER_MESSAGE" ? answer.message : response?.status === 413 ? FILE_ERRORS.FILE_TOO_LARGE : "The template couldn't be sent. Try again.");
}

/**
 * Sends one message after another, in the order they were written. A message that failed keeps its key,
 * so sending the same words again can't deliver them twice when only the answer was lost.
 */
function useSend({ id: chatId, leadId, opportunityId }: ChatPage["chat"]) {
    // For someone who can't open the lead, the opportunity their chat stands for.
    const sentFrom = useChatOpportunity(leadId) ?? opportunityId ?? null;
    const [waiting, setWaiting] = useState(0);
    const queue = useRef<Promise<unknown>>(Promise.resolve());
    const failedKeys = useRef(new Map<string, string>());
    const send = (written: Record<string, unknown>, file: File | null = null, uploads: Record<string, File> = {}): Promise<boolean> => {
        const message = sentFrom ? { ...written, sentFrom } : written;
        const chosen = Object.entries(uploads);
        const content = JSON.stringify(file ? { ...message, file: [file.name, file.size, file.lastModified] } : chosen.length ? { ...message, files: chosen.map(([blank, item]) => [blank, item.name, item.size, item.lastModified]) } : message);
        const idempotencyKey = failedKeys.current.get(content) ?? newKey();
        failedKeys.current.delete(content);
        setWaiting((current) => current + 1);
        const result = queue.current.then(async () => {
            try {
                if (file) await sendFile(chatId, file, { ...message, idempotencyKey });
                else if (chosen.length) await sendTemplateFiles(chatId, { ...message, idempotencyKey }, uploads);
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
    const { send } = useSend(page.chat);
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

/** Whether the person sending may change this blank. A template from an older answer has no such note: every blank is theirs. */
const blankOf = (template: ChatTemplate, key: string) => template.blanks?.find((blank) => blank.key === key) ?? { key, editable: true, masked: false };

function TemplatePicker({ page, onBack, onDone }: { page: ChatPage; onBack: () => void; onDone: (sent: boolean) => void }) {
    const { chat } = page;
    const [form, setForm] = useState<ChatTemplateForm | null>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [term, setTerm] = useState("");
    const [chosenId, setChosenId] = useState<string | null>(null);
    // What the person typed into the blanks they may change; everything else is shown as the server filled it.
    const [typed, setTyped] = useState<Record<string, string>>({});
    // A file the person chose for a heading in place of the default one (only where the admin allows it).
    const [files, setFiles] = useState<Record<string, File>>({});
    const { sending, send } = useSend(chat);
    const numberId = chat.number.id, leadId = chat.leadId;
    // The opportunity the chat was opened from (its own page), until the sender chooses another (W13).
    const openedFrom = useChatOpportunity(leadId);
    const [opportunityId, setOpportunityId] = useState<string | null>(openedFrom);
    useEffect(() => {
        let stale = false;
        setFailed(false);
        apiFetch<ChatTemplateForm>(`/communications/whatsapp/templates?${new URLSearchParams({ numberId, ...(leadId ? { leadId } : {}), ...(opportunityId ? { opportunityId } : {}) })}`)
            // A late answer for an earlier choice never replaces a newer one.
            .then((result) => { if (!stale) setForm(result); }, () => { if (!stale) setFailed(true); });
        return () => { stale = true; };
    }, [numberId, leadId, opportunityId, attempt]);

    const templates = form?.templates ?? null;
    const chosen = chosenId ? templates?.find((template) => template.id === chosenId) ?? null : null;
    if (chosen && form) {
        const editable = chosen.fields.filter((field) => blankOf(chosen, field.key).editable);
        const values = Object.fromEntries(chosen.fields.map((field) => [field.key, blankOf(chosen, field.key).editable ? (field.kind === "file" ? files[field.key]?.name : typed[field.key]) ?? chosen.values[field.key] ?? "" : chosen.values[field.key] ?? ""]));
        const missing = missingTemplateValues(chosen.components, values, chosen.category);
        // A fixed blank with nothing in it for this lead: only an admin can help (a fallback text).
        const stuck = missing.filter((field) => !blankOf(chosen, field.key).editable);
        const several = form.opportunities.length > 1 && (chosen.usesOpportunity || editable.length > 0);
        const mustChoose = !!chosen.usesOpportunity && form.chooseOpportunity;
        const submit = () => {
            if (sending || missing.length || mustChoose) return;
            // Only the blanks this person may change travel with the request; the server fills the rest.
            // A file goes with the request only when the person chose one; otherwise the server uses the default file.
            void send({ kind: "TEMPLATE", templateId: chosen.id, values: Object.fromEntries(editable.filter((field) => field.kind !== "file").map((field) => [field.key, values[field.key]])), ...(chosen.usesOpportunity && form.opportunityId ? { opportunityId: form.opportunityId } : {}) },
                null, Object.fromEntries(editable.filter((field) => field.kind === "file" && files[field.key]).map((field) => [field.key, files[field.key]]))).then(onDone);
        };
        const chooseFile = (key: string, media: "IMAGE" | "VIDEO" | "DOCUMENT", next: File | null | undefined) => {
            if (!next) return;
            const check = checkFile(next.name, next.size);
            if (!check.ok) { toast.error(FILE_ERRORS[check.code]); return; }
            if (!headerFileFits(media, check.type.mimeType, check.type.kind)) { toast.error(`This template takes another type of file here. ${HEADER_FILE_HELP[media]}`); return; }
            setFiles((current) => ({ ...current, [key]: next }));
        };
        /** A fixed value in words: a place by its name, address and point; an offer's end; a file by its name. */
        const fixedWords = (kind: string | undefined, value: string) => {
            if (kind === "location") { const place = locationValue(value); return place ? [place.name, place.address, `${place.latitude}, ${place.longitude}`].filter(Boolean).join(" · ") : ""; }
            return kind === "expiry" ? expiryWords(value) ?? "" : value;
        };
        return (
            <form className="flex max-h-[80%] flex-col border-t" onSubmit={(event) => { event.preventDefault(); submit(); }}>
                <PickerHead title={templateTitle(chosen.name)} onBack={() => { setChosenId(null); setTyped({}); setFiles({}); }} backLabel="All templates" />
                <div className="min-h-0 space-y-3 overflow-y-auto px-4 pb-3">
                    {several ? (
                        <div className="space-y-1">
                            <Label htmlFor="whatsapp-opportunity">Which opportunity?</Label>
                            <Select value={form.opportunityId ?? ""} onValueChange={(id) => setOpportunityId(id)}>
                                <SelectTrigger id="whatsapp-opportunity" className="w-full"><SelectValue placeholder="Choose the opportunity this is about" /></SelectTrigger>
                                <SelectContent>{form.opportunities.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectContent>
                            </Select>
                        </div>
                    ) : null}
                    <TemplatePreview template={chosen} values={values} address={(blank) => (files[blank] ? null : `/api/communications/whatsapp/templates/${chosen.id}/files?key=${encodeURIComponent(blank)}`)} />
                    {chosen.note ? <p className="text-xs text-muted-foreground">{chosen.note}</p> : null}
                    {chosen.fields.map((field) => {
                        const blank = blankOf(chosen, field.key);
                        const label = field.label.charAt(0).toUpperCase() + field.label.slice(1);
                        if (!blank.editable) {
                            return (
                                <div key={field.key} className="space-y-0.5">
                                    <p className="text-sm font-medium">{label}</p>
                                    <p className="flex min-w-0 items-start gap-1.5 rounded-md bg-muted px-2 py-1 text-sm"><Lock className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden /><span className="min-w-0 break-words">{fixedWords(field.kind, values[field.key]) || "Nothing here"}</span></p>
                                    <p className="text-xs text-muted-foreground">{blank.masked ? "Hidden from you. The customer gets the real value." : "Set by your admin."}</p>
                                </div>
                            );
                        }
                        if (field.kind === "file" && field.media) {
                            const media = field.media, picked = files[field.key];
                            return (
                                <div key={field.key} className="space-y-1">
                                    <Label htmlFor={`whatsapp-${field.key}`}>{label}</Label>
                                    <p className="flex min-w-0 items-center gap-1.5 rounded-md bg-muted px-2 py-1 text-sm"><Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /><span className="min-w-0 flex-1 truncate">{picked?.name ?? blank.file?.name ?? "No file yet"}</span><span className="shrink-0 text-xs text-muted-foreground">{fileSize(picked?.size ?? blank.file?.size ?? null)}</span>
                                        {picked ? <IconButton type="button" label={blank.file ? "Use the usual file again" : "Remove the file"} onClick={() => setFiles((current) => { const next = { ...current }; delete next[field.key]; return next; })}><X className="size-4" /></IconButton> : null}
                                    </p>
                                    <input id={`whatsapp-${field.key}`} type="file" accept={headerAccept(media)} className="block w-full text-xs text-muted-foreground file:mr-2 file:rounded-md file:border file:bg-card file:px-2 file:py-1 file:text-xs file:font-medium" aria-describedby={`whatsapp-${field.key}-help`}
                                        onChange={(event) => { chooseFile(field.key, media, event.target.files?.[0]); event.target.value = ""; }} />
                                    <p id={`whatsapp-${field.key}-help`} className="text-xs text-muted-foreground">{blank.file ? "Choose another file for this message, or leave it. " : ""}{HEADER_FILE_HELP[media]}</p>
                                </div>
                            );
                        }
                        if (field.kind === "location") {
                            return <div key={field.key} className="space-y-1"><p className="text-sm font-medium">{label}</p><PlaceInputs label={label} value={values[field.key]} onChange={(json) => setTyped((current) => ({ ...current, [field.key]: json }))} /></div>;
                        }
                        if (field.kind === "expiry") {
                            return (
                                <div key={field.key} className="space-y-1">
                                    <p className="text-sm font-medium">{label}</p>
                                    <OfferEndInputs label={label} value={values[field.key]} onChange={(next) => setTyped((current) => ({ ...current, [field.key]: next }))} />
                                    <p className="text-xs text-muted-foreground">A date and time is in the workspace&apos;s time zone.</p>
                                </div>
                            );
                        }
                        return (
                            <div key={field.key} className="space-y-1">
                                <Label htmlFor={`whatsapp-${field.key}`}>{label}</Label>
                                <Input id={`whatsapp-${field.key}`} value={values[field.key]} maxLength={field.maxLength ?? 1024} onChange={(event) => setTyped((current) => ({ ...current, [field.key]: event.target.value }))} />
                                {form.insertable.length ? (
                                    <Select value="" onValueChange={(source) => { const item = form.insertable.find((option) => option.source === source); if (item) setTyped((current) => ({ ...current, [field.key]: [values[field.key], item.value].filter(Boolean).join(" ").slice(0, field.maxLength ?? 1024) })); }}>
                                        <SelectTrigger size="sm" aria-label={`Insert a field into ${field.label}`} className="w-full"><SelectValue placeholder="Insert a field" /></SelectTrigger>
                                        <SelectContent>
                                            {[...new Set(form.insertable.map((item) => item.group))].map((group) => (
                                                <SelectGroup key={group}><SelectLabel>{group}</SelectLabel>{form.insertable.filter((item) => item.group === group).map((item) => <SelectItem key={item.source} value={item.source}>{item.label}: {item.value.length > 40 ? `${item.value.slice(0, 40)}…` : item.value}</SelectItem>)}</SelectGroup>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                ) : null}
                            </div>
                        );
                    })}
                    {stuck.length && !mustChoose ? <p role="alert" className="text-sm text-status-warning-foreground">A field this template uses is empty. Ask a workspace admin to add a text for that case.</p> : null}
                </div>
                <div className="border-t p-3"><Button type="submit" className="w-full" disabled={sending || missing.length > 0 || mustChoose}>{sending ? "Sending…" : mustChoose ? "Choose the opportunity to send" : stuck.length ? "This template can't be sent here" : missing.length ? "Fill in every blank to send" : "Send template"}</Button></div>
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
                            {/* One an admin hasn't set up yet is shown, greyed, with what is missing. */}
                            <button type="button" aria-disabled={template.setupNeeded || undefined} onClick={() => { if (template.setupNeeded) { toast.info(NEEDS_SETUP_NOTE); return; } setTyped({}); setFiles({}); setChosenId(template.id); }}
                                className={`w-full rounded-md px-2 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${template.setupNeeded ? "cursor-default opacity-60" : "hover:bg-muted"}`}>
                                <span className="flex items-baseline justify-between gap-2"><span className="min-w-0 truncate text-sm font-medium">{templateTitle(template.name)}</span><span className="shrink-0 text-xs text-muted-foreground">{template.language}</span></span>
                                <span className="line-clamp-2 text-xs text-muted-foreground">{template.setupNeeded ? NEEDS_SETUP_NOTE : renderTemplate(template.components, template.values, template.category).body}</span>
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
export { templateTitle };

/**
 * A template as WhatsApp would show it, with these values. `values`: words; a file by its name, a place as
 * an object or JSON text, an offer's end as "after:48h" (W15). `address`: where a file blank's file can be
 * read from, when it has one to show.
 */
export function TemplatePreview({ template, values, address }: { template: Pick<ChatTemplate, "components"> & { category?: string }; values: Record<string, unknown>; address?: (blank: string) => string | null }) {
    return <TemplateBubble parts={renderTemplate(template.components, values, template.category)} label="Preview" address={address} />;
}
