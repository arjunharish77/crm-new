"use client";

import { useState } from "react";
import { useConfirm } from "@/components/common/dialogs-provider";
import { FormField } from "@/components/common/form-field";
import { SaveBar } from "@/components/common/save-bar";
import { Section } from "@/components/common/section";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { MCP_DEFAULT_LIMITS, MCP_LIMIT_LABELS, MCP_LIMIT_NAMES, type McpCallerKind, type McpLimitName } from "@/lib/mcp/limits";
import { differs } from "../../components/unsaved-guard";
import type { Overview, SettingsChange, TabProps } from "./shared";

const KINDS: McpCallerKind[] = ["PERSON", "AGENT"];
type LimitDraft = Record<McpCallerKind, Record<McpLimitName, string>>;
type Toggle = "changesEnabled" | "aiMayContact" | "showContacts" | "allowAiNetworks";
type Draft = Record<Toggle, boolean> & { limits: LimitDraft };

/** The limits in use: the saved or usual number, never above the highest allowed. */
function draftOf({ settings, ceilings }: Overview): Draft {
    const limits = Object.fromEntries(KINDS.map((kind) => [kind, Object.fromEntries(MCP_LIMIT_NAMES.map((name) => [name, String(Math.min(settings.limits[kind]?.[name] ?? MCP_DEFAULT_LIMITS[kind][name], ceilings[name]))]))])) as LimitDraft;
    return { changesEnabled: settings.changesEnabled, aiMayContact: settings.aiMayContact, showContacts: settings.showContacts, allowAiNetworks: settings.allowAiNetworks, limits };
}

const problemOf = (text: string, highest: number) => (/^\d{1,9}$/.test(text.trim()) && Number(text) <= highest ? undefined : `Enter a whole number up to ${highest.toLocaleString("en-IN")}.`);

export function SettingsTab({ overview, save }: TabProps) {
    const confirm = useConfirm();
    const saved = draftOf(overview);
    const [draft, setDraft] = useState(saved);
    const [saving, setSaving] = useState(false);
    const locked = !overview.settings.noticeAcceptedAt;
    const { ceilings } = overview;
    const hasProblem = KINDS.some((kind) => MCP_LIMIT_NAMES.some((name) => problemOf(draft.limits[kind][name], ceilings[name])));

    const submit = async () => {
        if (hasProblem) return;
        if (draft.showContacts && !saved.showContacts && !(await confirm({ title: "Show phone numbers and emails to AI apps?", description: "They are then sent to the AI company each person uses, for every record that person can see them on.", confirmLabel: "Show them", destructive: true }))) return;
        if (draft.aiMayContact && !saved.aiMayContact && !(await confirm({ title: "Let AI changes send messages and start calls?", description: "Your automations, first calls and voice bots then write to and call people after a change by an AI app, without anyone looking at it first. Text in a record can mislead an AI app.", confirmLabel: "Allow it", destructive: true }))) return;
        const change: SettingsChange = {};
        for (const key of ["changesEnabled", "aiMayContact", "showContacts", "allowAiNetworks"] as const) if (draft[key] !== saved[key]) change[key] = draft[key];
        // A limit left at its usual number isn't stored, so it keeps following the usual one.
        if (differs(draft.limits, saved.limits)) {
            change.limits = Object.fromEntries(KINDS.map((kind) => [kind, Object.fromEntries(MCP_LIMIT_NAMES.flatMap((name) => {
                const value = Number(draft.limits[kind][name]);
                return value === MCP_DEFAULT_LIMITS[kind][name] ? [] : [[name, value]];
            }))]));
        }
        setSaving(true);
        await save(change, "AI app settings saved");
        setSaving(false);
    };
    const toggle = (key: Toggle, label: string, note: string) => (
        <div className="flex items-start gap-3">
            <Switch id={`ai-${key}`} className="mt-0.5" checked={draft[key]} disabled={locked} aria-describedby={`ai-${key}-note`} onCheckedChange={(checked) => setDraft({ ...draft, [key]: checked })} />
            <div className="min-w-0">
                <Label htmlFor={`ai-${key}`}>{label}</Label>
                <p id={`ai-${key}-note`} className="text-xs text-muted-foreground">{note}</p>
            </div>
        </div>
    );
    const limits = (kind: McpCallerKind) => (
        <div className="grid grid-cols-1 items-end gap-x-4 gap-y-3 min-[420px]:grid-cols-2 xl:grid-cols-4">
            {MCP_LIMIT_NAMES.map((name) => (
                <FormField key={name} id={`ai-limit-${kind}-${name}`} label={MCP_LIMIT_LABELS[name]} error={problemOf(draft.limits[kind][name], ceilings[name])} help={`At most ${ceilings[name].toLocaleString("en-IN")}`}>
                    <Input type="number" inputMode="numeric" min={0} max={ceilings[name]} step={1} className="w-28" value={draft.limits[kind][name]} onChange={(event) => setDraft({ ...draft, limits: { ...draft.limits, [kind]: { ...draft.limits[kind], [name]: event.target.value } } })} />
                </FormField>
            ))}
        </div>
    );

    return (
        <div className="min-w-0 max-w-5xl">
            <Card className="gap-0 px-4 py-1">
                <Section layout="split" title="Changes" description="What people with “Read and change” may do.">
                    {toggle("changesEnabled", "Let AI apps change records", "Off: AI apps only read, whoever uses them. On: people with “Read and change” can also create and update records they may change in the CRM. A new or changed phone number or email of a record always waits for a person in AI requests.")}
                    {toggle("aiMayContact", "Changes made by an AI app may set off messages and calls", "Off: a message, first call or voice bot call that such a change would start waits in AI requests until a person confirms it. Notes, tasks and status changes run at once. On: it goes out as after a change by a person. Campaigns a person scheduled, and webhooks to other systems, are never held.")}
                </Section>
                <Section layout="split" title="Phone numbers and emails" description="Hidden in every answer unless you turn this on.">
                    {toggle("showContacts", "Show phone numbers and emails", "They are sent to the AI company the person uses. Leave this off unless people really need them.")}
                </Section>
                {overview.usesNetworkRule ? (
                    <Section layout="split" title="Approved networks" description="This workspace is limited to approved networks.">
                        {toggle("allowAiNetworks", "Allow approved AI apps", "Off: apps that run on the AI company's servers are refused. On: they are let in from the addresses that company publishes. Apps on a person's own computer still need an approved network.")}
                    </Section>
                ) : null}
                <Section layout="split" title="Limits for each person" description="Admins get a message when someone reaches a daily limit.">{limits("PERSON")}</Section>
                <Section layout="split" title="Limits for each agent" description="An agent works by itself, without a person.">{limits("AGENT")}</Section>
            </Card>
            <SaveBar dirty={differs(draft, saved)} saving={saving} onSave={() => void submit()} onDiscard={() => setDraft(saved)} message={hasProblem ? "Correct the limits first" : undefined} />
        </div>
    );
}
