"use client";

import { useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { MessageSquareText, Plus } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate } from "@/lib/date-format";
import { MAX_PROMPTS, type WorkspacePrompt } from "@/lib/mcp/prompts";
import { useActivityFetch } from "../../security/activity-shared";
import { PromptWindow } from "./prompt-window";
import { useReloadWhenShown, type TabProps } from "./shared";

type Answer = { prompts: WorkspacePrompt[]; builtIn: Array<{ name: string; title: string; description: string }> };
const PATH = "/settings/ai-apps/prompts";
const at = (prompt: WorkspacePrompt) => `${PATH}/${encodeURIComponent(prompt.id)}`;

// Ready questions the workspace writes itself. They appear in people's AI apps beside the built-in ones.
export function PromptsTab({ shown }: TabProps) {
    const confirm = useConfirm();
    const list = useActivityFetch<Answer>(PATH);
    useReloadWhenShown(shown, list.retry);
    const [editing, setEditing] = useState<WorkspacePrompt | "new" | null>(null);
    const [builtInOpen, setBuiltInOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const prompts = list.data?.prompts ?? [];

    const run = async (work: () => Promise<unknown>, done: string) => {
        setBusy(true);
        try {
            await work();
            toast.success(done);
            setEditing(null);
        } catch (error) {
            toast.error((error as Error)?.message || "The change couldn't be saved");
        } finally {
            setBusy(false);
            list.retry();
        }
    };
    const save = (body: Record<string, unknown>) => (editing && editing !== "new"
        ? run(() => apiFetch(at(editing), { method: "PUT", body: JSON.stringify(body) }), "Prompt saved")
        : run(() => apiFetch(PATH, { method: "POST", body: JSON.stringify(body) }), "Prompt added"));
    const turn = (prompt: WorkspacePrompt, isActive: boolean) => run(() => apiFetch(at(prompt), { method: "PATCH", body: JSON.stringify({ isActive }) }), isActive ? "Prompt switched on" : "Prompt switched off");
    const remove = async (prompt: WorkspacePrompt) => {
        if (await confirm({ title: `Delete ${prompt.title}?`, description: "It disappears from everyone's AI app. To keep the text for later, switch it off instead.", confirmLabel: "Delete", destructive: true })) await run(() => apiFetch(at(prompt), { method: "DELETE" }), "Prompt deleted");
    };

    const menu = (prompt: WorkspacePrompt) => (
        <RowActionsMenu
            label={`More for ${prompt.title}`}
            disabled={busy}
            actions={[
                { key: "edit", label: "Edit", onSelect: () => setEditing(prompt) },
                prompt.isActive ? { key: "off", label: "Switch off", onSelect: () => void turn(prompt, false) } : { key: "on", label: "Switch on", onSelect: () => void turn(prompt, true) },
                { key: "delete", label: "Delete", destructive: true, onSelect: () => void remove(prompt) },
            ]}
        />
    );
    const state = (prompt: WorkspacePrompt) => <StatusBadge tone={prompt.isActive ? "success" : "neutral"}>{prompt.isActive ? "On" : "Off"}</StatusBadge>;
    const columns: ColumnDef<WorkspacePrompt, any>[] = [
        { id: "title", accessorKey: "title", header: "Prompt", size: 240, enableSorting: true, cell: ({ row }) => <button type="button" className="block max-w-full truncate rounded-sm text-left font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={row.original.title} onClick={() => setEditing(row.original)}>{row.original.title}</button> },
        { id: "state", accessorFn: (prompt) => (prompt.isActive ? "On" : "Off"), header: "Status", size: 90, enableSorting: true, cell: ({ row }) => state(row.original) },
        { id: "description", accessorKey: "description", header: "What it is for", size: 360, cell: ({ row }) => <span className="block truncate" title={row.original.description}>{row.original.description}</span> },
        { id: "changedBy", accessorFn: (prompt) => prompt.updatedBy ?? "", header: "Last changed by", size: 160, enableSorting: true, cell: ({ row }) => <span className="block truncate" title={row.original.updatedBy ?? undefined}>{row.original.updatedBy ?? "—"}</span> },
        { id: "changed", accessorKey: "updatedAt", header: "Changed", size: 130, enableSorting: true, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums">{formatWorkspaceDate(row.original.updatedAt)}</span> },
        { id: "more", header: () => <span className="sr-only">Actions</span>, meta: { label: "More" }, size: 56, cell: ({ row }) => menu(row.original) },
    ];

    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 text-sm text-muted-foreground">Ready questions people can pick in Claude, beside the built-in ones.</p>
                <span className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" disabled={!list.data} onClick={() => setBuiltInOpen(true)}>Built-in prompts</Button>
                    <Button size="sm" disabled={!list.data || prompts.length >= MAX_PROMPTS} title={prompts.length >= MAX_PROMPTS ? `A workspace can have ${MAX_PROMPTS} prompts` : undefined} onClick={() => setEditing("new")}><Plus className="size-4" />Add prompt</Button>
                </span>
            </div>
            <DataTable
                columns={columns}
                data={prompts}
                getRowId={(prompt) => prompt.id}
                loading={list.loading && !list.data}
                error={list.failed ? "We couldn't load the prompts." : null}
                onRetry={list.retry}
                clientSort
                fixedLayout
                storageKey="ai-apps-prompts"
                mobileCard={(prompt) => (
                    <span className="block space-y-1.5 text-sm">
                        <span className="flex items-start justify-between gap-2"><span className="min-w-0 break-words font-medium">{prompt.title}</span>{menu(prompt)}</span>
                        <span className="flex flex-wrap items-center gap-2">{state(prompt)}<span className="min-w-0 break-words">{prompt.description}</span></span>
                    </span>
                )}
                emptyState={{ title: "No prompts of your own yet", description: "Write one for a question your team asks often, such as preparing a call.", icon: <MessageSquareText /> }}
            />
            {editing && list.data ? (
                <PromptWindow
                    prompt={editing === "new" ? null : editing}
                    taken={[...list.data.builtIn, ...prompts.filter((prompt) => editing === "new" || prompt.id !== editing.id)].map((prompt) => prompt.name)}
                    saving={busy}
                    onClose={() => setEditing(null)}
                    onSave={save}
                />
            ) : null}
            <StandardDialog open={builtInOpen} onClose={() => setBuiltInOpen(false)} title="Built-in prompts" subtitle="Each person sees the ones their CRM access allows." actions={<Button variant="outline" onClick={() => setBuiltInOpen(false)}>Close</Button>}>
                <ul className="space-y-2 text-sm">{(list.data?.builtIn ?? []).map((prompt) => <li key={prompt.name}><span className="font-medium">{prompt.title}</span><span className="block text-muted-foreground">{prompt.description}</span></li>)}</ul>
            </StandardDialog>
        </div>
    );
}
