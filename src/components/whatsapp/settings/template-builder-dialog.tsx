"use client";

import { useMemo, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { TemplatePreview } from "@/components/whatsapp/chat-composer";
import { apiFetch } from "@/lib/api";
import type { StepVariable } from "@/lib/whatsapp/automation-step";
import { draftComponents, draftProblems, templateFields, templateNameFrom, TEMPLATE_LANGUAGES, TEMPLATE_LIMITS, type TemplateDraft, type TemplateDraftButton } from "@/lib/whatsapp/templates";
import { TemplateBlanks } from "./template-blanks";
import type { AdminTemplate, Connection } from "./types";

const BUTTON_KINDS: Array<{ value: TemplateDraftButton["type"]; label: string }> = [
    { value: "QUICK_REPLY", label: "Quick reply" }, { value: "URL", label: "Open a link" }, { value: "PHONE_NUMBER", label: "Call a number" },
];
type DraftButton = { type: TemplateDraftButton["type"]; text: string; target: string };

/**
 * Write a WhatsApp template in the CRM (owner, 23 Dec 2026). The message on the left, the way it will
 * look on a phone on the right; "Send to Meta" hands it to Meta for review. Templates with a picture,
 * video or file at the top are still made in Meta's own tool and sync in.
 */
export function TemplateBuilderDialog({ connections, onClose, onCreated }: { connections: Connection[]; onClose: () => void; onCreated: (template: AdminTemplate) => void }) {
    const [connectionId, setConnectionId] = useState(connections[0]?.id ?? "");
    const [title, setTitle] = useState("");
    const [category, setCategory] = useState<TemplateDraft["category"]>("UTILITY");
    const [language, setLanguage] = useState("en");
    const [header, setHeader] = useState("");
    const [body, setBody] = useState("");
    const [footer, setFooter] = useState("");
    const [buttons, setButtons] = useState<DraftButton[]>([]);
    const [variables, setVariables] = useState<Record<string, StepVariable>>({});
    const [examples, setExamples] = useState<Record<string, string>>({});
    const [tried, setTried] = useState(false);
    const [sending, setSending] = useState(false);
    const [refusal, setRefusal] = useState<string | null>(null);
    const bodyRef = useRef<HTMLTextAreaElement>(null);

    const draft: TemplateDraft = useMemo(() => ({
        name: templateNameFrom(title), language, category, header, body, footer, examples,
        buttons: buttons.map((button): TemplateDraftButton => button.type === "URL" ? { type: "URL", text: button.text, url: button.target } : button.type === "PHONE_NUMBER" ? { type: "PHONE_NUMBER", text: button.text, phone: button.target } : { type: "QUICK_REPLY", text: button.text }),
    }), [title, language, category, header, body, footer, examples, buttons]);
    const components = useMemo(() => draftComponents(draft), [draft]);
    const fields = useMemo(() => templateFields(components), [components]);
    const problems = draftProblems(draft);
    // The preview shows each blank as its example, or as the blank itself until one is given.
    const previewValues = Object.fromEntries(fields.map((field) => [field.key, examples[field.key]?.trim() ?? ""]));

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
            const result = await apiFetch<{ created: true; template: AdminTemplate } | { created: false; reason: string }>(`/communications/whatsapp/connections/${connectionId}/templates`, {
                method: "POST",
                body: JSON.stringify({ ...draft, examples: Object.fromEntries(Object.entries(examples).filter(([key]) => known.has(key))), variables: Object.fromEntries(Object.entries(variables).filter(([key]) => known.has(key))) }),
            });
            if (!result.created) { setRefusal(result.reason); return; }
            toast.success("Sent to Meta for review");
            onCreated(result.template);
        } catch (error) {
            setRefusal((error as Error)?.message || "The template couldn't be sent to Meta.");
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
                    <FormField id="wa-template-header" label="Heading (optional)" help={`A short bold line on top. ${header.length}/${TEMPLATE_LIMITS.header}`}>
                        <Input value={header} maxLength={TEMPLATE_LIMITS.header} onChange={(event) => setHeader(event.target.value)} placeholder="Admissions update" />
                    </FormField>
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

                    {fields.length ? (
                        <fieldset className="min-w-0 space-y-2 border-t pt-3">
                            <legend className="sr-only">Blanks</legend>
                            <p className="text-sm font-medium">What fills each blank</p>
                            <p className="text-xs text-muted-foreground">Choose the lead field, and give an example for Meta&apos;s review. The person sending can still change the value.</p>
                            <TemplateBlanks template={{ components, fields }} variables={variables} onChange={setVariables} ask="The sender types it" examples={examples} onExamplesChange={setExamples} hidePreview />
                        </fieldset>
                    ) : null}

                    {tried && problems.length ? (
                        <ul role="alert" className="list-disc space-y-0.5 rounded-md border border-status-danger bg-status-danger/40 py-2 pl-7 pr-3 text-sm">{problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
                    ) : null}
                    {refusal ? <p role="alert" className="rounded-md border border-status-danger bg-status-danger/40 px-3 py-2 text-sm"><span className="font-medium">Meta didn&apos;t accept it: </span>{refusal}</p> : null}
                </div>

                <aside aria-label="How it will look" className="min-w-0 md:sticky md:top-0 md:self-start">
                    <p className="mb-1.5 text-xs font-medium text-muted-foreground">On the phone</p>
                    <div className="rounded-xl border bg-muted/50 p-3">
                        {body.trim() || header.trim() ? <TemplatePreview template={{ components }} values={previewValues} /> : <p className="py-6 text-center text-xs text-muted-foreground">The message appears here as you write it.</p>}
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">A picture, video or file on top is made in Meta&apos;s WhatsApp Manager; it shows up here after &quot;Update from Meta&quot;.</p>
                </aside>
            </div>
        </StandardDialog>
    );
}
