"use client";

import { useMemo, useState } from "react";
import { FormField } from "@/components/common/form-field";
import { RecordPicker } from "@/components/common/record-picker";
import { StandardDialog } from "@/components/common/standard-dialog";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AGENT_DAYS, type AgentRecords } from "@/lib/mcp/agents";
import { MCP_DEFAULT_LIMITS, MCP_LIMIT_LABELS, MCP_LIMIT_NAMES, type McpLimitName, type McpLimits } from "@/lib/mcp/limits";
import { UnsavedGuard, differs } from "../../components/unsaved-guard";
import type { Agent, AgentChoices, Overview } from "./shared";

const RECORDS: Array<{ value: AgentRecords; label: string }> = [
    { value: "OWN", label: "One person's records" },
    { value: "TEAM", label: "One team's records" },
    { value: "ALL", label: "All records of the workspace" },
];
const LEVEL_NOTE = { read: null, everyday: "Changes records at once", sensitive: "A person confirms it first" } as const;

const draftOf = (agent: Agent | null) => ({
    name: agent?.name ?? "", responsibleId: agent?.responsible?.id ?? null as string | null, confirmerId: agent?.confirmer?.id ?? null as string | null,
    records: agent?.records ?? "OWN" as AgentRecords, recordsOfId: agent?.recordsOf?.id ?? null as string | null, templateId: agent?.template?.id ?? "",
    tools: agent?.tools ?? [] as string[], showContacts: agent?.showContacts ?? false,
    limits: Object.fromEntries(MCP_LIMIT_NAMES.map((name) => [name, agent?.limits[name] === undefined ? "" : String(agent.limits[name])])) as Record<McpLimitName, string>,
});

/** Add or edit an agent (decision 7): it starts with nothing, and everything it gets is chosen here. */
export function AgentWindow({ agent, choices, overview, saving, onClose, onSave }: {
    agent: Agent | null; choices: AgentChoices; overview: Overview; saving: boolean; onClose: () => void; onSave: (body: Record<string, unknown>) => Promise<void>;
}) {
    const [opened] = useState(() => draftOf(agent));
    const [draft, setDraft] = useState(opened);
    const set = (change: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...change }));
    const { settings, ceilings } = overview;

    // A ticked tool of a part that is off for now isn't offered, and stays ticked.
    const groups = useMemo(() => {
        const found = new Map<string, AgentChoices["tools"]>();
        for (const tool of choices.tools) found.set(tool.group, [...(found.get(tool.group) ?? []), tool]);
        return [...found];
    }, [choices.tools]);
    const changesSomething = choices.tools.some((tool) => tool.level !== "read" && draft.tools.includes(tool.name));
    // Whatever it changes can need a person: a new phone number, or a message that the change would send.
    const asksSomeone = changesSomething;
    const tick = (names: string[], on: boolean) => set({ tools: on ? [...new Set([...draft.tools, ...names])] : draft.tools.filter((name) => !names.includes(name)) });

    const usual = (name: McpLimitName) => Math.min(settings.limits.AGENT?.[name] ?? MCP_DEFAULT_LIMITS.AGENT[name], ceilings[name]);
    const limitProblem = (name: McpLimitName) => {
        const text = draft.limits[name].trim();
        return !text || (/^\d{1,9}$/.test(text) && Number(text) <= ceilings[name]) ? undefined : `Enter a whole number up to ${ceilings[name].toLocaleString("en-IN")}.`;
    };
    const missing = draft.name.trim().length < 2 ? "Give the agent a name."
        : !draft.responsibleId ? "Choose who looks after it."
            : draft.records !== "ALL" && !draft.recordsOfId ? "Choose whose records it uses."
                : !draft.tools.length ? "Tick what it may do."
                    : MCP_LIMIT_NAMES.some(limitProblem) ? "Correct the limits." : null;

    const submit = () => {
        const limits: Partial<McpLimits> = {};
        for (const name of MCP_LIMIT_NAMES) if (draft.limits[name].trim()) limits[name] = Number(draft.limits[name]);
        return onSave({ ...draft, name: draft.name.trim(), recordsOfId: draft.records === "ALL" ? null : draft.recordsOfId, templateId: draft.templateId || null, limits });
    };

    return (
        <StandardDialog
            open
            onClose={onClose}
            maxWidth="md"
            title={agent ? `Edit ${agent.name}` : "Add agent"}
            subtitle={agent ? undefined : `It can do nothing until you say so here, and stops after ${AGENT_DAYS} days unless you renew it.`}
            actions={
                <>
                    {missing ? <span className="mr-auto text-sm text-muted-foreground">{missing}</span> : null}
                    <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
                    <Button onClick={() => void submit()} disabled={!!missing || !differs(draft, opened)} isLoading={saving}>{agent ? "Save changes" : "Add agent"}</Button>
                </>
            }
        >
            <UnsavedGuard dirty={differs(draft, opened)} pending={saving} />
            <Tabs defaultValue="who" className="min-w-0">
                <TabsList aria-label="Parts of the agent">
                    <TabsTrigger value="who">Who and which records</TabsTrigger>
                    <TabsTrigger value="tools">What it may do{draft.tools.length ? ` (${draft.tools.length})` : ""}</TabsTrigger>
                    <TabsTrigger value="limits">Limits</TabsTrigger>
                </TabsList>
                <TabsContent value="who" className="mt-3">
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        <FormField id="agent-name" label="Name" required help="Shown in the history of everything it changes."><Input value={draft.name} maxLength={80} onChange={(event) => set({ name: event.target.value })} /></FormField>
                        <FormField id="agent-responsible" label="Looked after by" required help="The agent stops when this person leaves."><RecordPicker entity="user" activeOnly allowClear={false} placeholder="Choose a person" value={draft.responsibleId} onChange={(id) => set({ responsibleId: id })} /></FormField>
                        <FormField id="agent-records" label="Records" help={draft.records === "ALL" ? "Every lead and opportunity of this workspace." : "It sees nothing else, whoever looks after it."}><OptionSelect value={draft.records} options={RECORDS} onValueChange={(value) => set({ records: value as AgentRecords })} /></FormField>
                        {draft.records === "ALL" ? <div className="hidden md:block" /> : (
                            <FormField id="agent-records-of" label={draft.records === "TEAM" ? "The team of" : "Whose records"} required help={draft.records === "TEAM" ? "Choose anyone in the team." : "What the agent adds belongs to this person."}>
                                <RecordPicker entity="user" activeOnly allowClear={false} placeholder="Choose a person" value={draft.recordsOfId} onChange={(id) => set({ recordsOfId: id })} />
                            </FormField>
                        )}
                        <FormField id="agent-template" label="Permission template" help="Hides the same fields and types as for people with it. It never gives the agent more."><OptionSelect emptyLabel="None" value={draft.templateId} options={choices.templates.map((entry) => ({ value: entry.id, label: entry.name }))} onValueChange={(templateId) => set({ templateId })} /></FormField>
                        <label className="flex items-start gap-3 text-sm md:pt-5">
                            <Checkbox className="mt-0.5" checked={draft.showContacts} onCheckedChange={(checked) => set({ showContacts: checked === true })} />
                            <span className="min-w-0"><span className="block font-medium">Show phone numbers and emails</span><span className="block text-xs text-muted-foreground">{settings.showContacts ? "They are sent to the service the agent runs on." : "Has no effect while they are hidden for the whole workspace under Settings."}</span></span>
                        </label>
                    </div>
                </TabsContent>
                <TabsContent value="tools" className="mt-3 space-y-3">
                    {changesSomething && !settings.changesEnabled ? <p className="text-sm text-muted-foreground">Changes are off for this workspace, so the agent only reads until you turn them on under Settings.</p> : null}
                    {asksSomeone ? (
                        <FormField id="agent-confirmer" className="max-w-md" label="Confirms its requests" help="Gets a notification and confirms or rejects each one in the CRM."><RecordPicker entity="user" activeOnly placeholder="The person who looks after it" value={draft.confirmerId} onChange={(id) => set({ confirmerId: id })} /></FormField>
                    ) : null}
                    <div className="gap-x-6 md:columns-2">
                        {groups.map(([group, tools]) => {
                            const names = tools.map((tool) => tool.name);
                            const on = names.filter((name) => draft.tools.includes(name)).length;
                            return (
                                <fieldset key={group} className="mb-3 min-w-0 break-inside-avoid">
                                    <legend className="sr-only">{group}</legend>
                                    <label className="flex items-start gap-2 border-b pb-1 text-sm font-semibold"><Checkbox className="mt-0.5" checked={on === names.length ? true : on ? "indeterminate" : false} onCheckedChange={(checked) => tick(names, checked === true)} /><span className="min-w-0">{group}</span></label>
                                    {tools.map((tool) => (
                                        <label key={tool.name} className="flex items-start gap-2 py-1 text-sm">
                                            <Checkbox className="mt-0.5" checked={draft.tools.includes(tool.name)} onCheckedChange={(checked) => tick([tool.name], checked === true)} />
                                            <span className="min-w-0">{tool.title}{LEVEL_NOTE[tool.level] ? <span className="text-xs text-muted-foreground"> · {LEVEL_NOTE[tool.level]}</span> : null}</span>
                                        </label>
                                    ))}
                                </fieldset>
                            );
                        })}
                    </div>
                </TabsContent>
                <TabsContent value="limits" className="mt-3">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        {MCP_LIMIT_NAMES.map((name) => (
                            <FormField key={name} id={`agent-limit-${name}`} label={MCP_LIMIT_LABELS[name]} error={limitProblem(name)} help={`Empty: the workspace's limit, ${usual(name).toLocaleString("en-IN")}. At most ${ceilings[name].toLocaleString("en-IN")}.`}>
                                <Input type="number" inputMode="numeric" min={0} max={ceilings[name]} step={1} className="w-32" value={draft.limits[name]} onChange={(event) => set({ limits: { ...draft.limits, [name]: event.target.value } })} />
                            </FormField>
                        ))}
                    </div>
                </TabsContent>
            </Tabs>
        </StandardDialog>
    );
}
