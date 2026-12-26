"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Paperclip, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { TemplatePreview } from "@/components/whatsapp/chat-composer";
import { apiFetch } from "@/lib/api";
import type { BlankSetting } from "@/lib/whatsapp/blanks";
import { FILE_ERRORS, fileSize, SAMPLE_FILE_HELP, SAMPLE_NAMES, sampleAccept, sampleFileProblem } from "@/lib/whatsapp/files";
import { draftComponents, draftProblems, templateFields, templateNameFrom, TEMPLATE_LANGUAGES, TEMPLATE_LIMITS, type MediaKind, type TemplateDraft, type TemplateDraftButton } from "@/lib/whatsapp/templates";
import { ConnectDialog } from "./connect-dialog";
import { TemplateBlanks, UNSET_BLANK } from "./template-blanks";
import type { AdminTemplate, Connection } from "./types";

const BUTTON_KINDS: Array<{ value: TemplateDraftButton["type"]; label: string }> = [
    { value: "QUICK_REPLY", label: "Quick reply" }, { value: "URL", label: "Open a link" }, { value: "PHONE_NUMBER", label: "Call a number" },
];
type DraftButton = { type: TemplateDraftButton["type"]; text: string; target: string };
type Heading = "NONE" | "TEXT" | MediaKind;
const HEADINGS: Array<{ value: Heading; label: string }> = [
    { value: "NONE", label: "None" }, { value: "TEXT", label: "Text" }, { value: "IMAGE", label: "Picture" }, { value: "VIDEO", label: "Video" }, { value: "DOCUMENT", label: "File" },
];
const MEDIA_BLANK = "header.media";
type Answer = { created: true; template: AdminTemplate } | { created: false; reason: string };

/** A new template with its sample file. `apiFetch` speaks JSON only and gives up after 30 seconds; a video takes longer. */
async function sendWithSample(connectionId: string, draft: Record<string, unknown>, sample: File, keep: boolean): Promise<Answer> {
    const form = new FormData();
    form.set("draft", JSON.stringify(draft));
    form.set("sample", sample);
    form.set("keepSample", String(keep));
    const response = await fetch(`/api/communications/whatsapp/connections/${connectionId}/templates`, { method: "POST", body: form });
    const answer = await response.json().catch(() => null);
    if (!response.ok || !answer) throw new Error(answer?.code === "USER_MESSAGE" ? answer.message : response.status === 413 ? FILE_ERRORS.FILE_TOO_LARGE : "The template couldn't be sent to Meta. Try again.");
    return answer as Answer;
}

/**
 * Write a WhatsApp template in the CRM (owner, 23 Dec 2026). The message on the left, the way it will
 * look on a phone on the right; "Send to Meta" hands it to Meta for review. Since 26 Dec 2026 (owner) the
 * heading can also be a picture, a video or a file: Meta reviews it with a sample file, which it takes only
 * under the account's App ID (`onConnectionSaved`: that id was added from here, read the accounts again).
 */
export function TemplateBuilderDialog({ connections, onClose, onCreated, onConnectionSaved }: { connections: Connection[]; onClose: () => void; onCreated: (template: AdminTemplate) => void; onConnectionSaved: () => void }) {
    const [connectionId, setConnectionId] = useState(connections[0]?.id ?? "");
    const [title, setTitle] = useState("");
    const [category, setCategory] = useState<TemplateDraft["category"]>("UTILITY");
    const [language, setLanguage] = useState("en");
    const [heading, setHeading] = useState<Heading>("TEXT");
    const [header, setHeader] = useState("");
    // The sample file, with an address in this browser for the preview, let go when another is chosen or the window closes.
    const [sample, setSample] = useState<{ file: File; url: string } | null>(null);
    const [sampleProblem, setSampleProblem] = useState<string | null>(null);
    const [keepSample, setKeepSample] = useState(true);
    const [addingAppId, setAddingAppId] = useState(false);
    const [body, setBody] = useState("");
    const [footer, setFooter] = useState("");
    const [buttons, setButtons] = useState<DraftButton[]>([]);
    const [variables, setVariables] = useState<Record<string, BlankSetting>>({});
    const [examples, setExamples] = useState<Record<string, string>>({});
    const [tried, setTried] = useState(false);
    const [sending, setSending] = useState(false);
    const [refusal, setRefusal] = useState<{ byMeta: boolean; words: string } | null>(null);
    const bodyRef = useRef<HTMLTextAreaElement>(null);
    const picker = useRef<HTMLInputElement>(null);
    const sampleUrl = sample?.url;
    useEffect(() => () => { if (sampleUrl) URL.revokeObjectURL(sampleUrl); }, [sampleUrl]);

    const media = heading === "NONE" || heading === "TEXT" ? null : heading;
    const connection = connections.find((item) => item.id === connectionId) ?? null;
    const appIdMissing = !!media && !!connection && !connection.appId;
    const chooseHeading = (next: Heading) => { setHeading(next); setSample(null); setSampleProblem(null); };
    const chooseSample = (file: File | undefined) => {
        if (!file || !media) return;
        const problem = sampleFileProblem(media, file);
        setSampleProblem(problem);
        // A file Meta wouldn't take never replaces one it would.
        if (!problem) setSample({ file, url: URL.createObjectURL(file) });
    };

    const draft: TemplateDraft = useMemo(() => ({
        name: templateNameFrom(title), language, category, header: heading === "TEXT" ? header : "", body, footer, examples,
        ...(media ? { headerMedia: media, sample: sample ? { name: sample.file.name, size: sample.file.size } : null } : {}),
        buttons: buttons.map((button): TemplateDraftButton => button.type === "URL" ? { type: "URL", text: button.text, url: button.target } : button.type === "PHONE_NUMBER" ? { type: "PHONE_NUMBER", text: button.text, phone: button.target } : { type: "QUICK_REPLY", text: button.text }),
    }), [title, language, category, heading, media, sample, header, body, footer, examples, buttons]);
    const components = useMemo(() => draftComponents(draft), [draft]);
    const fields = useMemo(() => templateFields(components), [components]);
    // The heading's file has its own controls beside the heading; the rest are the words' blanks.
    const wordFields = fields.filter((field) => field.kind !== "file");
    const problems = [...draftProblems(draft), ...(appIdMissing ? [`Add the App ID to ${connection!.name}: Meta needs it to take the sample ${SAMPLE_NAMES[media!]}.`] : [])];
    // The preview shows each blank as its example, or as the blank itself until one is given.
    const previewValues = Object.fromEntries(fields.map((field) => [field.key, field.key === MEDIA_BLANK ? sample?.file.name ?? "" : examples[field.key]?.trim() ?? ""]));
    // A picture and a video are shown; a file is named.
    const previewAddress = (blank: string) => (blank === MEDIA_BLANK && media !== "DOCUMENT" ? sampleUrl ?? null : null);
    const mediaEditable = variables[MEDIA_BLANK]?.editable === true;

    const addBlank = () => {
        const next = `{{${fields.filter((field) => field.key.startsWith("body.")).length + 1}}}`;
        const box = bodyRef.current;
        const at = box ? box.selectionStart ?? body.length : body.length;
        setBody(`${body.slice(0, at)}${next}${body.slice(at)}`);
        requestAnimationFrame(() => { box?.focus(); box?.setSelectionRange(at + next.length, at + next.length); });
    };
    const changeButton = (index: number, change: Partial<DraftButton>) => setButtons((current) => current.map((button, at) => (at === index ? { ...button, ...change } : button)));

    const send = async () => {
        setTried(true);
        setRefusal(null);
        if (problems.length || !connectionId) return;
        setSending(true);
        try {
            const known = new Set(fields.map((field) => field.key));
            // Every blank is sent with its choice: one left alone has no default and is fixed, so the template says it needs set-up.
            // The sample goes as the file itself, not as its name and size.
            const request = { ...draft, sample: undefined, examples: Object.fromEntries(Object.entries(examples).filter(([key]) => known.has(key))), variables: Object.fromEntries(fields.map((field) => [field.key, variables[field.key] ?? UNSET_BLANK])) };
            const result = media && sample
                ? await sendWithSample(connectionId, request, sample.file, keepSample)
                : await apiFetch<Answer>(`/communications/whatsapp/connections/${connectionId}/templates`, { method: "POST", body: JSON.stringify(request) });
            if (!result.created) { setRefusal({ byMeta: true, words: result.reason }); return; }
            toast.success("Sent to Meta for review");
            onCreated(result.template);
        } catch (error) {
            setRefusal({ byMeta: false, words: (error as Error)?.message || "The template couldn't be sent to Meta." });
        } finally {
            setSending(false);
        }
    };

    return (
        <StandardDialog
            open onClose={sending ? () => undefined : onClose} maxWidth="md" title="New WhatsApp template"
            subtitle="Meta reviews every template before it can be used, usually within a few minutes."
            actions={<><Button variant="outline" onClick={onClose} disabled={sending}>Cancel</Button><Button onClick={() => void send()} isLoading={sending} disabled={sending}>Send to Meta for review</Button></>}
        >
            <div className="grid min-w-0 gap-4 md:grid-cols-[minmax(0,1fr)_280px]">
                <div className="min-w-0 space-y-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                        <FormField id="wa-template-name" label="Name" required help={title.trim() ? `Meta will know it as ${draft.name || "…"}` : "For your team, such as Fee reminder."}>
                            <Input value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} placeholder="Fee reminder" autoFocus />
                        </FormField>
                        {connections.length > 1 ? (
                            <FormField id="wa-template-account" label="WhatsApp account" required>
                                <Select value={connectionId} onValueChange={setConnectionId}><SelectTrigger id="wa-template-account" className="w-full"><SelectValue /></SelectTrigger><SelectContent>{connections.map((connection) => <SelectItem key={connection.id} value={connection.id}>{connection.name}</SelectItem>)}</SelectContent></Select>
                            </FormField>
                        ) : null}
                        <FormField id="wa-template-category" label="Kind" required help={category === "MARKETING" ? "Offers and news. Meta charges more, and people can opt out." : "About something the person already did or asked for."}>
                            <Select value={category} onValueChange={(value) => setCategory(value as TemplateDraft["category"])}><SelectTrigger id="wa-template-category" className="w-full"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="UTILITY">Update or reminder</SelectItem><SelectItem value="MARKETING">Marketing</SelectItem></SelectContent></Select>
                        </FormField>
                        <FormField id="wa-template-language" label="Language" required>
                            <Select value={language} onValueChange={setLanguage}><SelectTrigger id="wa-template-language" className="w-full"><SelectValue /></SelectTrigger><SelectContent>{TEMPLATE_LANGUAGES.map((item) => <SelectItem key={item.code} value={item.code}>{item.label}</SelectItem>)}</SelectContent></Select>
                        </FormField>
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor="wa-template-heading">Heading (optional)</Label>
                        <div className="grid items-start gap-2 sm:grid-cols-[150px_minmax(0,1fr)]">
                            <Select value={heading} onValueChange={(value) => chooseHeading(value as Heading)}><SelectTrigger id="wa-template-heading" aria-describedby="wa-template-heading-help" className="w-full"><SelectValue /></SelectTrigger><SelectContent>{HEADINGS.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent></Select>
                            {heading === "TEXT" ? <Input aria-label="Heading text" value={header} maxLength={TEMPLATE_LIMITS.header} onChange={(event) => setHeader(event.target.value)} placeholder="Admissions update" />
                                : media ? (
                                    <div className="flex min-w-0 items-center gap-2">
                                        <p className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md bg-muted px-2 py-1.5 text-sm">
                                            <Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                                            <span className={sample ? "min-w-0 flex-1 truncate font-medium" : "min-w-0 flex-1 truncate text-muted-foreground"} title={sample?.file.name}>{sample?.file.name ?? `No sample ${SAMPLE_NAMES[media]} yet`}</span>
                                            {sample ? <span className="shrink-0 text-xs text-muted-foreground">{fileSize(sample.file.size)}</span> : null}
                                        </p>
                                        <input ref={picker} type="file" accept={sampleAccept(media)} className="hidden" aria-label={`Sample ${SAMPLE_NAMES[media]}`} onChange={(event) => { chooseSample(event.target.files?.[0]); event.target.value = ""; }} />
                                        <Button type="button" variant="outline" onClick={() => picker.current?.click()}>{sample ? "Replace" : "Choose a file"}</Button>
                                    </div>
                                ) : null}
                        </div>
                        <p id="wa-template-heading-help" className="text-xs text-muted-foreground">{heading === "TEXT" ? `A short bold line on top. ${header.length}/${TEMPLATE_LIMITS.header}` : media ? `Meta reviews the template with this sample. ${SAMPLE_FILE_HELP[media]}` : "Nothing above the message."}</p>
                        {sampleProblem ? <p role="alert" className="text-xs text-destructive">{sampleProblem}</p> : null}
                        {appIdMissing ? (
                            <p role="status" className="text-sm text-status-warning-foreground">{connection!.name} has no App ID yet. Meta needs it to take the sample {SAMPLE_NAMES[media!]}. <Button type="button" variant="link" className="h-auto p-0" onClick={() => setAddingAppId(true)}>Add the App ID</Button></p>
                        ) : null}
                        {media ? (
                            <div className="space-y-1 pt-1 text-xs text-muted-foreground">
                                <label className="flex items-center gap-2"><Switch size="sm" checked={keepSample} onCheckedChange={setKeepSample} />Also send this {SAMPLE_NAMES[media]} with the template. You can replace it later.</label>
                                <label className="flex items-center gap-2"><Switch size="sm" checked={mediaEditable} onCheckedChange={(editable) => setVariables((current) => ({ ...current, [MEDIA_BLANK]: { ...UNSET_BLANK, editable } }))} />Users may change the {SAMPLE_NAMES[media]} when they send it</label>
                                {!keepSample && !mediaEditable ? <p className="text-status-warning-foreground">Nobody can send the template until you choose its {SAMPLE_NAMES[media]} in the template&apos;s settings.</p> : null}
                            </div>
                        ) : null}
                    </div>
                    <FormField id="wa-template-body" label="Message" required help={`Write {{1}}, {{2}} where a name or a date should go, or use "Add a blank". ${body.length}/${TEMPLATE_LIMITS.body.toLocaleString()}`}>
                        <Textarea ref={bodyRef} rows={5} value={body} maxLength={TEMPLATE_LIMITS.body} onChange={(event) => setBody(event.target.value)} placeholder="Hi {{1}}, your application for {{2}} is in. We'll call you within a day." />
                    </FormField>
                    <Button type="button" variant="outline" size="sm" onClick={addBlank}><Plus className="size-4" />Add a blank</Button>
                    <FormField id="wa-template-footer" label="Footer (optional)" help={`Small grey text at the end. ${footer.length}/${TEMPLATE_LIMITS.footer}`}>
                        <Input value={footer} maxLength={TEMPLATE_LIMITS.footer} onChange={(event) => setFooter(event.target.value)} placeholder="Reply STOP to opt out" />
                    </FormField>

                    <fieldset className="min-w-0 space-y-2">
                        <legend className="text-sm font-medium">Buttons (optional)</legend>
                        {buttons.map((button, index) => (
                            <div key={index} className="grid items-start gap-2 sm:grid-cols-[150px_minmax(0,1fr)_minmax(0,1fr)_auto]">
                                <Select value={button.type} onValueChange={(value) => changeButton(index, { type: value as DraftButton["type"], target: "" })}><SelectTrigger aria-label={`Button ${index + 1}: what it does`} className="w-full"><SelectValue /></SelectTrigger><SelectContent>{BUTTON_KINDS.map((kind) => <SelectItem key={kind.value} value={kind.value}>{kind.label}</SelectItem>)}</SelectContent></Select>
                                <Input aria-label={`Button ${index + 1}: text`} value={button.text} maxLength={TEMPLATE_LIMITS.buttonText} placeholder="Button text" onChange={(event) => changeButton(index, { text: event.target.value })} />
                                {button.type === "QUICK_REPLY" ? <span className="self-center text-xs text-muted-foreground">The person&apos;s tap comes back as a reply.</span>
                                    : <Input aria-label={`Button ${index + 1}: ${button.type === "URL" ? "link" : "phone number"}`} value={button.target} placeholder={button.type === "URL" ? "https://example.edu/apply" : "+919876543210"} inputMode={button.type === "URL" ? "url" : "tel"} onChange={(event) => changeButton(index, { target: event.target.value })} />}
                                <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove button ${index + 1}`} onClick={() => setButtons((current) => current.filter((_, at) => at !== index))}><Trash2 className="size-4" /></Button>
                            </div>
                        ))}
                        {buttons.length < TEMPLATE_LIMITS.buttons ? <Button type="button" variant="outline" size="sm" onClick={() => setButtons((current) => [...current, { type: "QUICK_REPLY", text: "", target: "" }])}><Plus className="size-4" />Add a button</Button> : null}
                    </fieldset>

                    {wordFields.length ? (
                        <fieldset className="min-w-0 space-y-2 border-t pt-3">
                            <legend className="sr-only">Blanks</legend>
                            <p className="text-sm font-medium">What fills each blank</p>
                            <p className="text-xs text-muted-foreground">Choose what fills it, and give an example for Meta&apos;s review. A value is fixed for the person sending unless you let users change it.</p>
                            <TemplateBlanks template={{ components, fields: wordFields }} variables={variables} onChange={setVariables} lockable examples={examples} onExamplesChange={setExamples} hidePreview />
                        </fieldset>
                    ) : null}

                    {tried && problems.length ? (
                        <ul role="alert" className="list-disc space-y-0.5 rounded-md border border-status-danger bg-status-danger/40 py-2 pl-7 pr-3 text-sm">{problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
                    ) : null}
                    {refusal ? <p role="alert" className="rounded-md border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{refusal.byMeta ? <span className="font-medium">Meta didn&apos;t accept it: </span> : null}{refusal.words}</p> : null}
                </div>

                <aside aria-label="How it will look" className="min-w-0 md:sticky md:top-0 md:self-start">
                    <p className="mb-1.5 text-xs font-medium text-muted-foreground">On the phone</p>
                    <div className="rounded-xl border bg-muted/50 p-3">
                        {body.trim() || draft.header?.trim() || media ? <TemplatePreview template={{ components }} values={previewValues} address={previewAddress} /> : <p className="py-6 text-center text-xs text-muted-foreground">The message appears here as you write it.</p>}
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">A place on top, a coupon code, a limited-time offer, a form, cards to swipe and login codes are made in Meta&apos;s WhatsApp Manager. They show up here after &quot;Update from Meta&quot;, and their files and values are then set here.</p>
                </aside>
            </div>
            {addingAppId && connection ? <ConnectDialog connection={connection} onClose={() => setAddingAppId(false)} onSaved={() => { setAddingAppId(false); toast.success("Account saved"); onConnectionSaved(); }} /> : null}
        </StandardDialog>
    );
}
