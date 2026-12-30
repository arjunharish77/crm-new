"use client";

import { useState } from "react";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DETAIL_WORDS, guessBlank, NEWS_KINDS, NEWS_VALUES, newsKinds, openBlanks, PHONE_CHANNELS, type NewsBlank, type NewsKind, type NewsValue } from "@/lib/portals/news";
import type { PortalSettings } from "@/lib/portals/settings";
import { ChoiceControl } from "../builder/controls";
import { FormWindow, refuse } from "../payments/shared";
import type { NewsTemplate, PortalOptions } from "../portal-api";

type Messages = PortalSettings["messages"];
type Channel = "sms" | "whatsapp";
type Props = { messages: Messages; options: PortalOptions; off: boolean; withInterviews: boolean; onChange: (change: Partial<Messages>) => void; errors: Record<string, string> };

/** Which message goes out on which way. Emails have fixed words; an SMS and a WhatsApp message need a template. */
export function NewsSection({ messages, options, off, withInterviews, onChange, errors }: Props) {
    const [open, setOpen] = useState<{ kind: NewsKind; channel: Channel } | null>(null);
    const templates = options.news ?? { sms: [], whatsapp: [] }, kinds = newsKinds.filter((kind) => withInterviews || !kind.startsWith("INTERVIEW") || messages.phone[kind]);
    const choose = (kind: NewsKind, channel: Channel, choice: unknown) => {
        const { [channel]: _old, ...rest } = messages.phone[kind] ?? {}, next = { ...rest, ...(choice ? { [channel]: choice } : {}) }, { [kind]: _kind, ...others } = messages.phone;
        onChange({ phone: { ...others, ...(Object.keys(next).length ? { [kind]: next } : {}) } as Messages["phone"] });
    };
    const cell = (kind: NewsKind, channel: Channel) => {
        const choice = messages.phone[kind]?.[channel], template = choice ? templates[channel].find((entry) => entry.id === choice.templateId) : null, error = errors[`messages.phone.${kind}.${channel}`], words = choice ? template?.name ?? "Template is gone" : "Off";
        return (
            <TableCell>
                <Button type="button" size="xs" variant="outline" className={choice ? "max-w-40 justify-start" : "max-w-40 justify-start border-dashed"} disabled={off} onClick={() => setOpen({ kind, channel })} aria-label={`${NEWS_KINDS[kind].label}, ${channel === "sms" ? "SMS" : "WhatsApp"}: ${words}`}><span className={choice ? "truncate" : "truncate text-muted-foreground"}>{words}</span></Button>
                {error || (choice && !template) ? <span className="block text-xs text-destructive">{error ?? "Choose another one"}</span> : null}
            </TableCell>
        );
    };
    return (
        <Section title="What they hear, and how" description="Emails have ready words and a link to their page. An SMS or a WhatsApp message goes to the phone number of the lead, with a template you choose. “Do not SMS”, “Do not WhatsApp” and your monthly limit count. Staging sends emails only.">
            {options.ready.sms ? null : <p className="mb-2 text-xs text-muted-foreground">SMS isn&apos;t set up for this workspace yet, so no SMS goes out.</p>}
            {options.ready.whatsappNews ? null : <p className="mb-2 text-xs text-muted-foreground">WhatsApp isn&apos;t switched on for this workspace yet, so no WhatsApp message goes out.</p>}
            <Table className="min-w-[560px]">
                <TableHeader><TableRow><TableHead>Message</TableHead><TableHead className="w-24">Email</TableHead><TableHead className="w-44">SMS</TableHead><TableHead className="w-44">WhatsApp</TableHead></TableRow></TableHeader>
                <TableBody autoPage={false}>{kinds.map((kind) => {
                    const { label, email } = NEWS_KINDS[kind];
                    return (
                        <TableRow key={kind}>
                            <TableCell className="font-medium">{label}</TableCell>
                            <TableCell>{email ? <Switch size="sm" checked={messages[email]} onCheckedChange={(on) => onChange({ [email]: on })} disabled={off} aria-label={`${label}, email`} /> : <span className="text-xs text-muted-foreground">Always</span>}</TableCell>
                            {cell(kind, "sms")}{cell(kind, "whatsapp")}
                        </TableRow>
                    );
                })}</TableBody>
            </Table>
            {open ? <NewsWindow key={`${open.kind}.${open.channel}`} {...open} templates={templates[open.channel]} now={messages.phone[open.kind]?.[open.channel] ?? null} onClose={() => setOpen(null)} onSave={(choice) => choose(open.kind, open.channel, choice)} /> : null}
        </Section>
    );
}

type Choice = { templateId: string; numberId?: string | null; blanks: Record<string, NewsBlank> };
const VALUES = (Object.keys(NEWS_VALUES) as NewsValue[]).map((value) => ({ value, label: NEWS_VALUES[value].label as string }));
function NewsWindow({ kind, channel, templates, now, onClose, onSave }: { kind: NewsKind; channel: Channel; templates: NewsTemplate[]; now: Choice | null; onClose: () => void; onSave: (choice: Choice | null) => void }) {
    const [choice, setChoice] = useState<Choice | null>(now), template = choice ? templates.find((entry) => entry.id === choice.templateId) : undefined, way = PHONE_CHANNELS[channel === "sms" ? "SMS" : "WHATSAPP"];
    const pick = (id: string | undefined) => {
        const next = templates.find((entry) => entry.id === id);
        setChoice(next ? { templateId: next.id, blanks: Object.fromEntries(next.fields.flatMap(({ key, label }) => { const guess = guessBlank(key) ?? guessBlank(label); return guess ? [[key, guess]] : []; })) } : null);
    };
    const blank = (key: string, value: NewsBlank | undefined) => setChoice((old) => { if (!old) return old; const { [key]: _old, ...rest } = old.blanks; return { ...old, blanks: value ? { ...rest, [key]: value } : rest }; });
    const save = async () => {
        if (choice && !template) refuse("Choose a template.", {});
        const open = choice && template ? openBlanks(template.fields.map((field) => field.key), choice) : [];
        if (open.length) refuse("Choose what fills every blank.", Object.fromEntries(open.map((key) => [key, "Choose something"])));
        // Only the blanks this template has.
        onSave(choice && template ? { ...choice, blanks: Object.fromEntries(template.fields.map(({ key }) => [key, choice.blanks[key]])) } : null);
    };
    return (
        <FormWindow title={`${way}: ${NEWS_KINDS[kind].label}`} subtitle={channel === "sms" ? "Templates come from Settings › Communications." : "Approved templates of your WhatsApp account."} saveLabel="Use this" dirty={JSON.stringify(choice) !== JSON.stringify(now)} onClose={onClose} save={save}>
            {(errors) => <>
                <ChoiceControl label="Template" value={choice?.templateId} none={`Off: no ${way === "SMS" ? "SMS" : "WhatsApp message"}`} onChange={pick} choices={templates.map((entry) => ({ value: entry.id, label: entry.name }))} help={templates.length ? undefined : "There is no template yet that can be used here."} />
                {template ? <p className="whitespace-pre-wrap break-words rounded-md border bg-muted/40 px-2.5 py-2 text-xs">{template.text}</p> : null}
                {template?.note ? <p className="rounded-md bg-status-warning px-2.5 py-1.5 text-xs text-status-warning-foreground">{template.note}</p> : null}
                {template && (template.numbers?.length ?? 0) > 1 ? <ChoiceControl label="Sent from" value={choice?.numberId ?? undefined} none="The number they already chat with, else the usual one" onChange={(numberId) => setChoice((old) => old && { ...old, numberId: numberId ?? null })} choices={template.numbers!.map(({ id, name }) => ({ value: id, label: name }))} /> : null}
                {template?.fields.length ? <p className="text-xs text-muted-foreground">“{NEWS_VALUES.detail.label}” says here: {DETAIL_WORDS[kind]}.</p> : null}
                {template?.fields.map(({ key, label }) => {
                    const value = choice?.blanks[key];
                    return (
                        <div key={key} className="space-y-1">
                            <ChoiceControl label={/^blank/i.test(label) ? label : `Blank: ${label}`} value={value?.from} placeholder="Choose" onChange={(from) => blank(key, from ? { from: from as NewsBlank["from"], ...(from === "text" ? { text: "" } : {}) } : undefined)} choices={[...VALUES, { value: "text", label: "Fixed words" }]} />
                            {value?.from === "text" ? <Input aria-label={`Words for ${label}`} value={value.text ?? ""} maxLength={500} onChange={(event) => blank(key, { from: "text", text: event.target.value })} /> : null}
                            {errors[key] ? <p className="text-xs text-destructive">{errors[key]}</p> : null}
                        </div>
                    );
                })}
            </>}
        </FormWindow>
    );
}
