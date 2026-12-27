"use client";

import Link from "next/link";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatCount } from "@/lib/display/format";
import { CAMPAIGN_PACE, campaignPace, LEFT_OUT_NOTE, leftOutNote, META_BILLING_NOTE, recordWord, sendingTime, type AudienceCheck, type CampaignRecords } from "@/lib/whatsapp/campaigns";
import { templateOnNumber } from "@/lib/whatsapp/blanks";
import { templateTitle } from "@/lib/whatsapp/chat-types";
import { HIDDEN_PART_NOTE } from "@/lib/whatsapp/hidden-merge";
import { TemplateBubble } from "@/components/whatsapp/template-parts";
import { renderTemplate, type TemplateComponent, type TemplatePreview as PreviewText } from "@/lib/whatsapp/templates";

// The parts of the campaign form and the campaign page that belong to a WhatsApp campaign sent through
// the workspace's own WhatsApp account (owner decision W11): the number and template, and the check of
// the audience. The server side is src/lib/server/marketing-whatsapp.ts.

export type WhatsAppCampaignOptions = {
    available: boolean; paused: boolean;
    numbers: Array<{ id: string; connectionId: string; phone: string; name: string | null; isDefault: boolean }>;
    /** `numberIds`: the numbers a template may be sent from; null for every number of its account (W14). */
    templates: Array<{ id: string; connectionId: string; name: string; language: string; category: string; components: TemplateComponent[]; numberIds?: string[] | null; fields: Array<{ key: string; label: string; from: string | null }> }>;
};

/** What POST /marketing/audience/preview adds for a campaign through the account. */
export type WhatsAppCheck = {
    records?: CampaignRecords;
    check: AudienceCheck;
    preview: { leadName: string | null; title?: string; text: PreviewText; wouldGet: boolean; hiddenPart?: boolean } | null;
    problems: string[]; notes: string[];
    from: { phone: string; name: string | null } | null;
    template: { name: string; language: string; category: string } | null;
    pace: number;
};

export type AccountRouteDraft = { numberId: string; templateId: string };
/** The form's own state: the account route is chosen once the key is there, even before a template is. */
export function draftRoute(draft: { channel?: string; fallbackConfig?: { whatsapp?: Partial<AccountRouteDraft> | null } | null }): AccountRouteDraft | null {
    const route = draft.channel === "WHATSAPP" ? draft.fallbackConfig?.whatsapp : null;
    return route ? { numberId: route.numberId ?? "", templateId: route.templateId ?? "" } : null;
}

const SETTINGS = "/dashboard/settings/messaging/whatsapp?section=templates";
const labelOf = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// The message as a chat bubble, the way the chat's own template preview draws it. Kept here so the
// campaign pages don't load the chat window's code for it.
// Since W15 it also draws a picture, video, file or place on top, a limited-time offer and a carousel's cards.
function Bubble({ text, label }: { text: PreviewText; label: string }) {
    return <TemplateBubble parts={text} label={label} />;
}

/** Step 2 of the form: which of our numbers sends, and which approved template. */
export function WhatsAppCampaignMessage({ options, route, onRouteChange, pace, onPaceChange, quietHours, onQuietHoursChange, locked }: {
    options: WhatsAppCampaignOptions; route: AccountRouteDraft; onRouteChange: (route: AccountRouteDraft) => void;
    pace: number | undefined; onPaceChange: (pace: number) => void;
    quietHours: { enabled?: boolean; start?: string; end?: string } | undefined; onQuietHoursChange: (quietHours: { enabled: boolean; start: string; end: string }) => void;
    locked: boolean;
}) {
    const number = options.numbers.find((item) => item.id === route.numberId) ?? null;
    // A template belongs to one WhatsApp account; only that account's numbers can send it, or the ones an admin limited it to (W14).
    const templates = options.templates.filter((template) => !number || templateOnNumber(template, number));
    const template = options.templates.find((item) => item.id === route.templateId) ?? null;
    const unmatched = template?.fields.filter((field) => !field.from) ?? [];
    const hours = { enabled: quietHours?.enabled !== false, start: quietHours?.start ?? "21:00", end: quietHours?.end ?? "09:00" };
    return (
        <div className="min-w-0 space-y-3">
            {options.paused ? <p role="status" className="rounded-lg bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">WhatsApp sending is paused for this workspace for now. You can prepare the campaign; it can be launched when sending is on again.</p> : null}
            <div className="grid gap-3 md:grid-cols-2">
                <div className="min-w-0 space-y-1">
                    <Label htmlFor="whatsapp-campaign-number">Send from</Label>
                    <Select value={route.numberId} disabled={locked} onValueChange={(numberId) => {
                        const next = options.numbers.find((item) => item.id === numberId);
                        // Another account's number: its templates are different ones.
                        onRouteChange({ numberId, templateId: template && next && templateOnNumber(template, next) ? route.templateId : "" });
                    }}>
                        <SelectTrigger className="w-full" id="whatsapp-campaign-number"><SelectValue placeholder="Choose a number" /></SelectTrigger>
                        <SelectContent>{options.numbers.map((item) => <SelectItem key={item.id} value={item.id}>{item.phone}{item.name ? ` · ${item.name}` : ""}</SelectItem>)}</SelectContent>
                    </Select>
                </div>
                <div className="min-w-0 space-y-1">
                    <Label htmlFor="whatsapp-campaign-template">Template</Label>
                    <Select value={route.templateId} disabled={locked} onValueChange={(templateId) => onRouteChange({ ...route, templateId })}>
                        <SelectTrigger className="w-full" id="whatsapp-campaign-template"><SelectValue placeholder="Choose an approved template" /></SelectTrigger>
                        <SelectContent>{templates.map((item) => <SelectItem key={item.id} value={item.id}>{templateTitle(item.name)} · {item.language}</SelectItem>)}</SelectContent>
                    </Select>
                    {!templates.length ? <p className="text-xs text-muted-foreground">No approved template can be sent from this number yet. <Link href={SETTINGS} className="text-primary underline-offset-2 hover:underline">Open WhatsApp templates</Link></p> : null}
                </div>
            </div>
            {template ? (
                <div className="grid gap-3 md:grid-cols-2">
                    <div className="min-w-0 space-y-1">
                        <p className="text-sm font-medium">The message</p>
                        <Bubble label="The template" text={renderTemplate(template.components, Object.fromEntries(template.fields.map((field) => [field.key, field.from ? `[${field.from}]` : ""])), template.category)} />
                        <p className="text-xs text-muted-foreground">{template.category === "MARKETING" ? "A marketing template." : "A utility template."} The Preview step shows it with real values.</p>
                    </div>
                    <div className="min-w-0 space-y-1">
                        <p className="text-sm font-medium">What fills each blank</p>
                        {template.fields.length ? (
                            <ul className="divide-y rounded-lg border text-sm">
                                {template.fields.map((field) => (
                                    <li key={field.key} className="flex min-w-0 items-baseline justify-between gap-3 px-3 py-1.5">
                                        <span className="min-w-0 truncate text-muted-foreground">{labelOf(field.label)}</span>
                                        <span className={field.from ? "min-w-0 truncate" : "shrink-0 text-destructive"} title={field.from ?? undefined}>{field.from ?? "No default yet"}</span>
                                    </li>
                                ))}
                            </ul>
                        ) : <p className="text-sm text-muted-foreground">This template has no blanks: everyone gets the same words.</p>}
                        {unmatched.length ? <p role="alert" className="text-xs text-destructive">Give {unmatched.length === 1 ? "this blank" : "these blanks"} a default first: a campaign has nobody to type it, so nobody would get the message. <Link href={SETTINGS} className="underline underline-offset-2">Open WhatsApp templates</Link></p>
                            : template.fields.length ? <p className="text-xs text-muted-foreground">A campaign always uses these defaults. {LEFT_OUT_NOTE} Change them in <Link href={SETTINGS} className="text-primary underline-offset-2 hover:underline">WhatsApp templates</Link>.</p> : null}
                    </div>
                </div>
            ) : null}
            <div className="grid gap-3 md:grid-cols-3">
                <div className="min-w-0 space-y-1">
                    <Label htmlFor="whatsapp-campaign-pace">Messages a minute</Label>
                    <Input id="whatsapp-campaign-pace" type="number" min={CAMPAIGN_PACE.min} max={CAMPAIGN_PACE.max} disabled={locked} value={pace ?? CAMPAIGN_PACE.standard} aria-describedby="whatsapp-campaign-pace-help"
                        onChange={(event) => onPaceChange(Math.min(CAMPAIGN_PACE.max, Math.max(0, Math.trunc(Number(event.target.value) || 0))))} />
                    <p id="whatsapp-campaign-pace-help" className="text-xs text-muted-foreground">Up to {CAMPAIGN_PACE.max}. People&apos;s own chat messages always go first.</p>
                </div>
                <div className="min-w-0 space-y-1">
                    <Label htmlFor="whatsapp-campaign-quiet-start">No sending from</Label>
                    <Input id="whatsapp-campaign-quiet-start" type="time" disabled={locked} value={hours.start} onChange={(event) => onQuietHoursChange({ ...hours, start: event.target.value || "21:00" })} />
                </div>
                <div className="min-w-0 space-y-1">
                    <Label htmlFor="whatsapp-campaign-quiet-end">until</Label>
                    <Input id="whatsapp-campaign-quiet-end" type="time" disabled={locked} value={hours.end} onChange={(event) => onQuietHoursChange({ ...hours, end: event.target.value || "09:00" })} />
                    <p className="text-xs text-muted-foreground">Workspace time. A campaign still running then waits and carries on after.</p>
                </div>
            </div>
        </div>
    );
}

/** Who gets it and who is left out, with reasons and counts. Used before launch, in the form and in the launch question. */
export function WhatsAppAudienceCheck({ check, compact }: { check: WhatsAppCheck; compact?: boolean }) {
    const { total, checked, willGet, leftOut } = check.check;
    const left = leftOut.reduce((sum, item) => sum + item.count, 0);
    const records = check.records ?? "LEADS";
    const time = sendingTime(willGet, check.pace);
    return (
        <div className="min-w-0 space-y-2 text-sm">
            {check.problems.map((problem) => <p key={problem} role="alert" className="rounded-lg bg-status-danger px-3 py-2 text-status-danger-foreground">{problem}</p>)}
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                {check.from ? <><dt className="text-muted-foreground">Sends from</dt><dd className="min-w-0 break-words">{check.from.phone}{check.from.name ? ` · ${check.from.name}` : ""}</dd></> : null}
                {check.template ? <><dt className="text-muted-foreground">Template</dt><dd className="min-w-0 break-words">{templateTitle(check.template.name)}</dd></> : null}
                <dt className="text-muted-foreground">Will get it</dt>
                <dd className="font-medium tabular-nums">{formatCount(willGet)} of {formatCount(checked)} {recordWord(records, checked === 1)}{time ? `, over ${time} at ${formatCount(campaignPace(check.pace))} a minute` : ""}</dd>
                <dt className="text-muted-foreground">Left out</dt>
                <dd className="min-w-0">
                    {left ? (
                        <ul className="space-y-0.5">
                            {leftOut.map((item) => <li key={item.reason} className="flex min-w-0 items-baseline gap-2"><span className="w-12 shrink-0 text-right font-medium tabular-nums">{formatCount(item.count)}</span><span className="min-w-0 break-words">{item.label}</span></li>)}
                        </ul>
                    ) : "Nobody"}
                </dd>
            </dl>
            {checked < total ? <p className="text-xs text-muted-foreground">{formatCount(checked)} of {formatCount(total)} {recordWord(records, false)} were checked.</p> : null}
            {check.notes.map((note) => <p key={note} className="text-xs text-muted-foreground">{note}</p>)}
            {compact ? null : <p className="text-xs text-muted-foreground">{leftOutNote(records)}</p>}
            <p className="text-xs text-muted-foreground">{META_BILLING_NOTE}</p>
        </div>
    );
}

/** The template as one lead or opportunity of the audience gets it. */
export function WhatsAppLeadPreview({ check }: { check: WhatsAppCheck }) {
    const preview = check.preview;
    if (!preview) return <p className="text-sm text-muted-foreground">Choose an audience with somebody in it to see the message filled in.</p>;
    const one = recordWord(check.records ?? "LEADS", true);
    const who = [preview.leadName, preview.title].filter(Boolean).join(" · ");
    return (
        <div className="min-w-0 space-y-1">
            <p className="text-xs text-muted-foreground">{preview.wouldGet ? `As ${who || `one ${one} of this audience`} gets it` : `${who || `The first ${one}`} is left out; this is how far the message could be filled`}</p>
            <Bubble label="Preview with real values" text={preview.text} />
            {preview.hiddenPart ? <p className="text-xs text-muted-foreground">{HIDDEN_PART_NOTE} The customer gets the real value.</p> : null}
        </div>
    );
}
