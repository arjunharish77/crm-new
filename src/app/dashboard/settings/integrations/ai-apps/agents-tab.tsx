"use client";

import { useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Bot, Plus } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { RowActionsMenu, type RowAction } from "@/components/communications/shared/row-actions-menu";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DataTable } from "@/components/ui/data-table";
import { CopyField } from "@/components/whatsapp/settings/connect-dialog";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { AGENT_DAYS, AGENT_KEY_OVERLAP_HOURS, AGENT_STATE_WORDS, agentRecordsWords } from "@/lib/mcp/agents";
import { useActivityFetch } from "../../security/activity-shared";
import { AgentWindow } from "./agent-window";
import { useReloadWhenShown, type Agent, type AgentChoices, type TabProps } from "./shared";

type Answer = { agents: Agent[]; choices: AgentChoices; address: string };
type WithKey = { agent: Agent; key: string };
const PATH = "/settings/ai-apps/agents";
const at = (agent: Agent, more = "") => `${PATH}/${encodeURIComponent(agent.id)}${more}`;
const lastUsed = (agent: Agent) => (agent.lastUsedAt ? formatWorkspaceRelativeTime(agent.lastUsedAt) : "Not yet");

// Decision 7: programs that use the CRM by themselves, each with a key, rights and an end date of its own.
export function AgentsTab({ overview, shown }: TabProps) {
    const confirm = useConfirm();
    const list = useActivityFetch<Answer>(PATH);
    useReloadWhenShown(shown, list.retry);
    const [editing, setEditing] = useState<Agent | "new" | null>(null);
    const [replacing, setReplacing] = useState<Agent | null>(null);
    const [keepOld, setKeepOld] = useState(true);
    const [newKey, setNewKey] = useState<{ name: string; key: string } | null>(null);
    const [busy, setBusy] = useState(false);
    const accepted = !!overview.settings.noticeAcceptedAt;

    const run = async (work: () => Promise<void>) => {
        setBusy(true);
        try {
            await work();
        } catch (error) {
            toast.error((error as Error)?.message || "The change couldn't be saved");
        } finally {
            setBusy(false);
            list.retry();
        }
    };
    const save = (body: Record<string, unknown>) => run(async () => {
        if (editing && editing !== "new") {
            await apiFetch(at(editing), { method: "PUT", body: JSON.stringify(body) });
            toast.success("Agent saved");
        } else {
            const made = await apiFetch<WithKey>(PATH, { method: "POST", body: JSON.stringify(body) });
            setNewKey({ name: made.agent.name, key: made.key });
        }
        setEditing(null);
    });
    const change = (agent: Agent, body: { isActive: boolean } | { renew: true }, done: string) => run(async () => {
        await apiFetch(at(agent), { method: "PATCH", body: JSON.stringify(body) });
        toast.success(done);
    });
    const switchOff = async (agent: Agent) => {
        if (await confirm({ title: `Switch off ${agent.name}?`, description: "Its key is refused at once, and requests waiting for a confirmation can't be confirmed. You can switch it on again.", confirmLabel: "Switch off", destructive: true })) await change(agent, { isActive: false }, `${agent.name} is off`);
    };
    const replaceKey = () => run(async () => {
        if (!replacing) return;
        const made = await apiFetch<WithKey>(at(replacing, "/key"), { method: "POST", body: JSON.stringify({ keepOld }) });
        setReplacing(null);
        setNewKey({ name: made.agent.name, key: made.key });
    });

    const actions = (agent: Agent): RowAction[] => [
        { key: "edit", label: "Edit", onSelect: () => setEditing(agent) },
        { key: "renew", label: `Renew for ${AGENT_DAYS} days`, onSelect: () => void change(agent, { renew: true }, `${agent.name} works for another ${AGENT_DAYS} days`) },
        { key: "key", label: "Replace the key", onSelect: () => { setKeepOld(true); setReplacing(agent); } },
        agent.state === "OFF" ? { key: "on", label: "Switch on", onSelect: () => void change(agent, { isActive: true }, `${agent.name} is on`) } : { key: "off", label: "Switch off", destructive: true, onSelect: () => void switchOff(agent) },
    ];
    const menu = (agent: Agent) => <RowActionsMenu label={`More for ${agent.name}`} disabled={busy} actions={actions(agent)} />;
    const state = (agent: Agent) => <span title={AGENT_STATE_WORDS[agent.state].note ?? undefined}><StatusBadge tone={AGENT_STATE_WORDS[agent.state].tone}>{AGENT_STATE_WORDS[agent.state].label}</StatusBadge></span>;
    const records = (agent: Agent) => agentRecordsWords(agent.records, agent.recordsOf?.name ?? null);
    const columns: ColumnDef<Agent, any>[] = [
        { id: "name", accessorKey: "name", header: "Agent", size: 210, enableSorting: true, cell: ({ row }) => <button type="button" className="block max-w-full truncate rounded-sm text-left font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={row.original.name} onClick={() => setEditing(row.original)}>{row.original.name}</button> },
        { id: "state", accessorFn: (agent) => AGENT_STATE_WORDS[agent.state].label, header: "Status", size: 120, enableSorting: true, cell: ({ row }) => state(row.original) },
        { id: "records", accessorFn: records, header: "Records", size: 200, enableSorting: true, cell: ({ row }) => <span className="block truncate" title={records(row.original)}>{records(row.original)}</span> },
        { id: "tools", accessorFn: (agent) => agent.tools.length, header: "Actions", size: 90, enableSorting: true, cell: ({ row }) => <span className="tabular-nums">{row.original.tools.length}</span> },
        { id: "responsible", accessorFn: (agent) => agent.responsible?.name ?? "", header: "Looked after by", size: 170, enableSorting: true, cell: ({ row }) => <span className="block truncate" title={row.original.responsible?.name ?? undefined}>{row.original.responsible?.name ?? "—"}</span> },
        { id: "used", accessorFn: (agent) => agent.lastUsedAt ?? "", header: "Last used", size: 180, enableSorting: true, cell: ({ row }) => <span title={row.original.lastUsedAt ? formatWorkspaceDateTime(row.original.lastUsedAt) : undefined}>{lastUsed(row.original)}</span> },
        { id: "ends", accessorKey: "expiresAt", header: "Works until", size: 130, enableSorting: true, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums">{formatWorkspaceDate(row.original.expiresAt)}</span> },
        { id: "more", header: () => <span className="sr-only">Actions</span>, meta: { label: "More" }, size: 56, cell: ({ row }) => menu(row.original) },
    ];
    const add = <Button size="sm" disabled={!accepted || !list.data} onClick={() => setEditing("new")}><Plus className="size-4" />Add agent</Button>;
    // What a stopped agent needs, in words: a badge alone doesn't say it.
    const notes = (list.data?.agents ?? []).filter((agent) => ["ENDING", "PERSON_GONE", "TEMPLATE_GONE"].includes(agent.state));

    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 text-sm text-muted-foreground">An agent is a program that uses the CRM by itself, with a key instead of a person&apos;s sign-in.</p>
                {add}
            </div>
            {notes.length ? <ul className="space-y-1 rounded-lg bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">{notes.map((agent) => <li key={agent.id}><span className="font-medium">{agent.name}:</span> {AGENT_STATE_WORDS[agent.state].note}</li>)}</ul> : null}
            <DataTable
                columns={columns}
                data={list.data?.agents ?? []}
                getRowId={(agent) => agent.id}
                loading={list.loading && !list.data}
                error={list.failed ? "We couldn't load the agents." : null}
                onRetry={list.retry}
                clientSort
                fixedLayout
                storageKey="ai-apps-agents"
                mobileCard={(agent) => (
                    <span className="block space-y-1.5 text-sm">
                        <span className="flex items-start justify-between gap-2"><span className="min-w-0 break-words font-medium">{agent.name}</span>{menu(agent)}</span>
                        <span className="flex flex-wrap items-center gap-2">{state(agent)}<span>{records(agent)}</span></span>
                        <span className="block text-xs text-muted-foreground">Last used: {lastUsed(agent)} · Works until {formatWorkspaceDate(agent.expiresAt)}</span>
                    </span>
                )}
                emptyState={{ title: "No agents yet", description: accepted ? "Add one to let a program read or update the CRM, with only the rights you tick." : "Accept the notice about AI companies first.", icon: <Bot /> }}
            />
            {editing && list.data ? <AgentWindow agent={editing === "new" ? null : editing} choices={list.data.choices} overview={overview} saving={busy} onClose={() => setEditing(null)} onSave={save} /> : null}
            <StandardDialog
                open={!!replacing}
                onClose={() => { if (!busy) setReplacing(null); }}
                maxWidth="xs"
                title={`Replace the key of ${replacing?.name ?? ""}`}
                actions={<><Button variant="outline" disabled={busy} onClick={() => setReplacing(null)}>Cancel</Button><Button isLoading={busy} onClick={() => void replaceKey()}>Replace the key</Button></>}
            >
                <label className="flex items-start gap-3 text-sm">
                    <Checkbox className="mt-0.5" checked={keepOld} onCheckedChange={(checked) => setKeepOld(checked === true)} />
                    <span className="min-w-0"><span className="block font-medium">Keep the old key working for {AGENT_KEY_OVERLAP_HOURS} hours</span><span className="block text-xs text-muted-foreground">Time to put the new key into the program. Untick this if someone else may have seen the old key.</span></span>
                </label>
            </StandardDialog>
            <StandardDialog open={!!newKey} onClose={() => setNewKey(null)} title={`Key of ${newKey?.name ?? ""}`} subtitle="Copy it now. It isn't shown again; you can only replace it." actions={<Button onClick={() => setNewKey(null)}>I have copied it</Button>}>
                {newKey ? (
                    <div className="space-y-3">
                        <CopyField id="agent-key" label="Key" value={newKey.key} />
                        <CopyField id="agent-address" label="CRM address" value={list.data?.address ?? ""} />
                        <p className="text-sm text-muted-foreground">Put both into the program&apos;s own settings: the key goes in as a bearer token. Don&apos;t send it by email or chat.</p>
                    </div>
                ) : null}
            </StandardDialog>
        </div>
    );
}
