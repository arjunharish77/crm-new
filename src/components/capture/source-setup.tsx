"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useConfirm } from "@/components/common/dialogs-provider";
import { FormField } from "@/components/common/form-field";
import { RecordPicker } from "@/components/common/record-picker";
import { SamplePayload, type SamplePayloadData } from "@/components/common/sample-payload";
import { Section } from "@/components/common/section";
import { SourceValue } from "@/components/leads/source-values";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { RevealedSecretValue, useHideSecretOnLeave } from "@/app/dashboard/settings/integrations/revealed-secret";
import { apiFetch } from "@/lib/api";
import { ANSWER_LABELS, ANSWERS, type CaptureAnswer } from "@/lib/capture/settings";
import type { SourceSettings } from "@/lib/capture/sources";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { toast } from "sonner";
import { copyText, CopyValue } from "./copy-value";
import { MetaForms } from "./meta-forms";
import { API, send, words, type SourceOptions, type SourceShown } from "./shared";

export type Draft = { name: string; isActive: boolean; connectionId: string | null; settings: SourceSettings };
export type PartProps = { source: SourceShown; options: SourceOptions; draft: Draft; onChange: (draft: Draft) => void; disabled?: boolean };
const NONE = "NONE";

const SAMPLE = JSON.stringify({ lead_id: "A-1042", name: "Demo Student 1", phone: "+919876543210", email: "demo.student1@example.com", city: "Pune" });
const sampleFor = (url: string): SamplePayloadData => ({
    method: "POST", url, headers: { "Content-Type": "application/json", "X-Capture-Key": "<the key>" }, body: SAMPLE,
    curl: `curl -X POST '${url}' -H 'Content-Type: application/json' -H 'X-Capture-Key: <the key>' -d '${SAMPLE}'`,
});

/** How the sender reaches the CRM: its address and its key, which is shown once. */
function Address({ source, onSource }: { source: SourceShown; onSource: (source: SourceShown) => void }) {
    const confirm = useConfirm(), box = useRef<HTMLDivElement>(null), [key, setKey] = useState<string | null>(null), [making, setMaking] = useState(false);
    useHideSecretOnLeave(!!key, () => setKey(null), box);
    const google = source.kind === "GOOGLE_ADS";
    const make = async () => {
        if (source.hasKey && !(await confirm({ title: "Make a new key?", description: "The present key goes on working for 24 hours, so that you can enter the new one without losing a lead.", confirmLabel: "Make a new key" }))) return;
        setMaking(true);
        try { const answer = await apiFetch<{ key: string; source: SourceShown }>(`${API}/${source.id}/key`, send("POST")); setKey(answer.key); onSource(answer.source); } catch (error) { toast.error(words(error, "The key couldn't be made.")); } finally { setMaking(false); }
    };
    return (
        <Section layout="split" title={google ? "Connect the form" : "Their system"} description={google ? "In Google Ads, open the lead form, then “Export leads from Google Ads”, “Webhook integration”. Enter these two there and press “Send test data”." : "Give the agency this address and a key. Without a system of their own they can upload files instead, see “Agency page”."}>
            <CopyValue id="source-address" label={google ? "Webhook URL" : "Address"} value={source.address ?? ""} />
            <div ref={box} className="space-y-2">
                {key ? <RevealedSecretValue id="source-key" label="Key" shown={{ value: key, once: true }} onceNote="Copy the key now. It isn't shown again." onCopy={(value) => void copyText(value, "Key")} onHide={() => setKey(null)} /> : null}
                <div className="flex flex-wrap items-center gap-3">
                    <Button type="button" variant="outline" isLoading={making} onClick={() => void make()}>{source.hasKey ? "Make a new key" : "Make a key"}</Button>
                    <span className="text-xs text-muted-foreground">{!source.hasKey ? "No key yet, so nothing can be sent." : `The key ends in ${source.keyHint}, made ${formatWorkspaceDateTime(source.keyChangedAt)}.`}{source.previousKeyUntil ? ` The one before works until ${formatWorkspaceDateTime(source.previousKeyUntil)}.` : ""}</span>
                </div>
            </div>
            {google ? null : (
                <details className="text-sm">
                    <summary className="cursor-pointer text-primary">What their developer needs to know</summary>
                    <div className="mt-2 space-y-2">
                        <p className="text-muted-foreground">Send each lead with POST as JSON or as form fields, with the key in the header <code className="font-mono text-xs">X-Capture-Key</code>. The names of the fields are free: they are matched under “Fields”. With <code className="font-mono text-xs">lead_id</code> the same lead sent twice counts once.</p>
                        <SamplePayload sample={sampleFor(source.address ?? "")} />
                    </div>
                </details>
            )}
        </Section>
    );
}

export function SourceSetup({ source, options, draft, onChange, onSource, disabled }: PartProps & { onSource: (source: SourceShown) => void }) {
    const { settings } = draft, set = (patch: Partial<SourceSettings>) => onChange({ ...draft, settings: { ...settings, ...patch } });
    const types = options.types.filter((type) => type.isActive || type.id === settings.typeId), type = types.find((item) => item.id === settings.typeId);
    return (
        <Card className="max-w-5xl gap-0 px-4 py-1">
            <Section layout="split" title="Source">
                <div className="grid gap-3 md:grid-cols-2">
                    <FormField id="source-name" label="Name" required><Input value={draft.name} maxLength={120} disabled={disabled} onChange={(event) => onChange({ ...draft, name: event.target.value })} /></FormField>
                    <FormField id="source-label" label="Source of its leads" help="Empty: the name of this source.">{disabled ? <Input value={settings.leadSource} placeholder={draft.name} disabled /> : <SourceValue value={settings.leadSource} placeholder={draft.name || undefined} onChange={(leadSource) => set({ leadSource: leadSource.slice(0, 120) })} />}</FormField>
                </div>
                <div className="flex items-center gap-3"><Switch id="source-on" checked={draft.isActive} disabled={disabled} onCheckedChange={(isActive) => onChange({ ...draft, isActive })} /><Label htmlFor="source-on">Take in leads from this source</Label></div>
            </Section>
            {source.kind === "META" ? (
                <Section layout="split" title="Forms" description={<>The page and the forms whose leads come here. The access is under <Link href="/dashboard/settings/integrations/lead-sources?tab=connections" className="text-primary hover:underline">Connections</Link>.</>}>
                    <MetaForms options={options} value={{ connectionId: draft.connectionId, page: settings.page, forms: settings.forms }} disabled={disabled} onChange={(meta) => onChange({ ...draft, connectionId: meta.connectionId, settings: { ...settings, page: meta.page, forms: meta.forms } })} />
                </Section>
            ) : <Address source={source} onSource={onSource} />}
            <Section layout="split" title="What is made" description="A person who is in the CRM already is updated, not added twice.">
                <Segmented label="What is made" value={settings.makes} onChange={(makes) => set(makes === "BOTH" ? { makes, typeId: settings.typeId ?? types.find((item) => item.isActive)?.id ?? null } : { makes })} options={[{ value: "LEAD", label: "A lead" }, { value: "BOTH", label: "A lead and an opportunity" }]} />
                {settings.makes === "BOTH" ? (
                    <div className="grid gap-3 md:grid-cols-3">
                        <FormField id="source-type" label="Opportunity type" required>
                            <Select value={settings.typeId ?? ""} disabled={disabled} onValueChange={(typeId) => set({ typeId, stageId: null })}><SelectTrigger className="w-full" aria-label="Opportunity type"><SelectValue placeholder="Choose" /></SelectTrigger><SelectContent>{types.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectContent></Select>
                        </FormField>
                        <FormField id="source-stage" label="Starts in">
                            <Select value={settings.stageId ?? NONE} disabled={disabled} onValueChange={(stageId) => set({ stageId: stageId === NONE ? null : stageId })}><SelectTrigger className="w-full" aria-label="Starts in"><SelectValue /></SelectTrigger><SelectContent><SelectItem value={NONE}>The first stage</SelectItem>{type?.stages.filter((stage) => !stage.isClosed && !stage.isWon).map((stage) => <SelectItem key={stage.id} value={stage.id}>{stage.name}</SelectItem>)}</SelectContent></Select>
                        </FormField>
                        <FormField id="source-title" label="Title" help="Empty: made from the lead and the type."><Input value={settings.title} maxLength={200} disabled={disabled} onChange={(event) => set({ title: event.target.value })} /></FormField>
                    </div>
                ) : null}
            </Section>
            <Section layout="split" title="Who gets the leads" description="Somebody who comes again stays with the person who has the lead.">
                <div className="flex flex-wrap items-center gap-2">
                    <Select value={settings.assign.to} disabled={disabled} onValueChange={(to) => set({ assign: { to: to as SourceSettings["assign"]["to"], id: null } })}>
                        <SelectTrigger className="w-64" aria-label="Who gets the leads"><SelectValue /></SelectTrigger>
                        <SelectContent><SelectItem value="RULES">By the assignment rules</SelectItem><SelectItem value="TEAM">In turn within a team</SelectItem><SelectItem value="PERSON">One person</SelectItem></SelectContent>
                    </Select>
                    {settings.assign.to === "TEAM" ? <Select value={settings.assign.id ?? ""} disabled={disabled} onValueChange={(id) => set({ assign: { to: "TEAM", id } })}><SelectTrigger className="w-64" aria-label="Team"><SelectValue placeholder="Choose the team" /></SelectTrigger><SelectContent>{options.teams.map((team) => <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>)}</SelectContent></Select> : null}
                    {settings.assign.to === "PERSON" ? <RecordPicker entity="user" activeOnly allowClear={false} className="w-64" placeholder="Choose the person" value={settings.assign.id} disabled={disabled} onChange={(id) => set({ assign: { to: "PERSON", id } })} /> : null}
                </div>
            </Section>
            {source.kind === "AGENCY" ? (
                <Section layout="split" title="Answer to their system" description="When the person is in the CRM already.">
                    <Select value={settings.answer ?? NONE} disabled={disabled} onValueChange={(answer) => set({ answer: answer === NONE ? null : (answer as CaptureAnswer) })}>
                        <SelectTrigger className="w-80 max-w-full" aria-label="Answer to their system"><SelectValue /></SelectTrigger>
                        <SelectContent><SelectItem value={NONE}>As set in Capture rules</SelectItem>{ANSWERS.map((value) => <SelectItem key={value} value={value}>{ANSWER_LABELS[value]}</SelectItem>)}</SelectContent>
                    </Select>
                </Section>
            ) : null}
        </Card>
    );
}
