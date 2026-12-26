"use client";

import { useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Gauge, OctagonAlert, Pencil, Plus } from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { useReasonDialog } from "@/components/common/reason-dialog";
import { SaveBar } from "@/components/common/save-bar";
import { StatusBadge } from "@/components/common/status-badge";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { useActivityFetch } from "@/app/dashboard/settings/security/activity-shared";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { MCP_LIMIT_LABELS, MCP_LIMIT_NAMES, type McpLimitName, type McpLimits } from "@/lib/mcp/limits";
import { AppWindow, type PlatformApp } from "./app-window";

type WorkspaceUse = { id: string; name: string; isOn: boolean; requests: number; recordsRead: number; changes: number; openConnections: number };
type Platform = { stopped: boolean; stoppedReason: string | null; ceilings: McpLimits; highest: McpLimits; useDays: number; apps: PlatformApp[]; workspaces: WorkspaceUse[] };

const REASON_LABEL = "Reason (recorded in the platform audit log)";
const reasonProblem = (value: string) => (value.length < 5 ? "At least 5 characters." : value.length > 500 ? "At most 500 characters." : null);
const count = (value: number) => value.toLocaleString("en-IN");

// Super Admin › AI apps (docs/crm/modules/mcp.md, decisions 8, 9 and 11): the emergency switch, the approved
// apps, the highest limits a workspace may set, and how much each workspace uses it.
export default function PlatformAiAppsPage() {
    const page = useActivityFetch<Platform>("/platform-admin/ai-apps");
    const [reasonDialog, askReason] = useReasonDialog();
    const [editing, setEditing] = useState<PlatformApp | "new" | null>(null);
    const [active, setActive] = useState("apps");
    const [busy, setBusy] = useState(false);
    const data = page.data;

    const send = async (path: string, method: string, body: unknown, done: string) => {
        setBusy(true);
        try {
            await apiFetch(`/platform-admin/ai-apps${path}`, { method, body: JSON.stringify(body) });
            toast.success(done);
            return true;
        } catch (error) {
            toast.error((error as Error)?.message || "The change couldn't be saved");
            return false;
        } finally {
            setBusy(false);
            page.retry();
        }
    };
    const flip = async (stop: boolean) => {
        const reason = await askReason({
            title: stop ? "Stop AI apps in every workspace?" : "Let AI apps work again?",
            description: stop ? "Every AI app and agent is refused from the next request on, in every workspace. Connections and settings are kept." : "Connections that are still open work again at once.",
            label: REASON_LABEL, confirmLabel: stop ? "Stop AI apps" : "Start AI apps", required: true, destructive: stop, validate: reasonProblem, typedConfirmation: stop ? "STOP" : "START",
        });
        if (reason !== null) await send("/switch", "POST", { stopped: stop, reason, confirmation: stop ? "STOP" : "START" }, stop ? "AI apps are stopped everywhere" : "AI apps work again");
    };
    const saveLimits = async (limits: McpLimits) => {
        const reason = await askReason({ title: "Change the highest limits?", description: "A workspace that is above a new limit is held to it at once.", label: REASON_LABEL, confirmLabel: "Save limits", required: true, validate: reasonProblem });
        return reason !== null && send("/limits", "PUT", { limits, reason }, "Limits saved");
    };

    return (
        <div className="min-w-0 space-y-4">
            <PageHeader
                title="AI apps"
                description="Which AI apps may connect to the CRM, and how much workspaces use them."
                primaryAction={active === "apps" && data ? <Button onClick={() => setEditing("new")}><Plus className="size-4" />Add app</Button> : undefined}
            />
            {page.failed && !data ? <ErrorState description="The AI apps couldn't be loaded." onRetry={page.retry} /> : !data ? <FormSkeleton label="Loading the AI apps" /> : (
                <>
                    {page.failed ? <ErrorState variant="inline" description="This page couldn't be refreshed." onRetry={page.retry} /> : null}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-card px-3 py-2 text-sm">
                        <OctagonAlert aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                        <span className="font-medium">Emergency switch</span>
                        <StatusBadge tone={data.stopped ? "danger" : "success"}>{data.stopped ? "Stopped everywhere" : "Working"}</StatusBadge>
                        <span className="order-last w-full min-w-0 break-words text-muted-foreground sm:order-none sm:w-auto sm:flex-1">{data.stopped ? (data.stoppedReason ? `Reason: ${data.stoppedReason}` : "No reason is recorded.") : "Stops every AI app and agent in every workspace at once."}</span>
                        <Button size="sm" variant="outline" className="ml-auto" disabled={busy} onClick={() => void flip(!data.stopped)}>{data.stopped ? "Start again" : "Stop all"}</Button>
                    </div>
                    <SettingsSections
                        label="AI apps"
                        onValueChange={setActive}
                        sections={[
                            { id: "apps", label: "Approved apps", content: <Apps apps={data.apps} onEdit={setEditing} /> },
                            { id: "limits", label: "Highest limits", content: <Limits ceilings={data.ceilings} highest={data.highest} saving={busy} onSave={saveLimits} /> },
                            { id: "use", label: "Use", content: <Use rows={data.workspaces} days={data.useDays} /> },
                        ]}
                    />
                </>
            )}
            {editing ? <AppWindow key={editing === "new" ? "new" : editing.id} app={editing === "new" ? null : editing} saving={busy} onClose={() => setEditing(null)}
                onSave={async (body) => { if (await send(editing === "new" ? "/apps" : `/apps/${encodeURIComponent(editing.id)}`, editing === "new" ? "POST" : "PUT", body, editing === "new" ? "App added" : "App saved")) setEditing(null); }} /> : null}
            {reasonDialog}
        </div>
    );
}

function Apps({ apps, onEdit }: { apps: PlatformApp[]; onEdit: (app: PlatformApp) => void }) {
    return (
        <div className="space-y-2">
            <p className="text-sm text-muted-foreground">An app that is off stops working in every workspace from its next request on.</p>
            <div className="overflow-hidden rounded-xl border bg-card">
                <Table data-phone-cards>
                    <TableHeader><TableRow><TableHead>App</TableHead><TableHead>State</TableHead><TableHead>Identity address</TableHead><TableHead className="text-right">Open connections</TableHead><TableHead><span className="sr-only">Edit</span></TableHead></TableRow></TableHeader>
                    <TableBody>
                        {apps.map((app) => (
                            <TableRow key={app.id}>
                                <TableCell className="font-medium">{app.name}</TableCell>
                                <TableCell><StatusBadge tone={app.isActive ? "success" : "neutral"}>{app.isActive ? "On" : "Off"}</StatusBadge></TableCell>
                                <TableCell className="max-w-96"><span className="block truncate" title={app.clientId}>{app.clientId}{app.clientIdRule === "UNDER" ? " and everything under it" : ""}</span></TableCell>
                                <TableCell className="text-right tabular-nums">{count(app.openConnections)}</TableCell>
                                <TableCell className="text-right"><IconButton size="icon-sm" variant="ghost" label={`Edit ${app.name}`} onClick={() => onEdit(app)}><Pencil className="size-4" /></IconButton></TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </div>
        </div>
    );
}

function Limits({ ceilings, highest, saving, onSave }: { ceilings: McpLimits; highest: McpLimits; saving: boolean; onSave: (limits: McpLimits) => Promise<boolean> }) {
    const saved = Object.fromEntries(MCP_LIMIT_NAMES.map((name) => [name, String(ceilings[name])])) as Record<McpLimitName, string>;
    // Only what was typed: everything else follows the saved numbers.
    const [typed, setTyped] = useState<Partial<Record<McpLimitName, string>>>({});
    const draft = { ...saved, ...typed };
    const problemOf = (name: McpLimitName) => (/^\d{1,9}$/.test(draft[name].trim()) && Number(draft[name]) >= 1 && Number(draft[name]) <= highest[name] ? undefined : `Enter a whole number from 1 to ${count(highest[name])}.`);
    const hasProblem = MCP_LIMIT_NAMES.some((name) => problemOf(name));
    const save = async () => {
        if (hasProblem) return;
        if (await onSave(Object.fromEntries(MCP_LIMIT_NAMES.map((name) => [name, Number(draft[name])])) as McpLimits)) setTyped({});
    };
    return (
        <div className="max-w-4xl space-y-3">
            <p className="text-sm text-muted-foreground">The most a workspace admin may set for one person or one agent.</p>
            <Card className="px-4 py-3">
                <div className="grid grid-cols-1 gap-x-4 gap-y-3 min-[420px]:grid-cols-2 xl:grid-cols-4">
                    {MCP_LIMIT_NAMES.map((name) => (
                        <FormField key={name} id={`ai-ceiling-${name}`} label={MCP_LIMIT_LABELS[name]} error={problemOf(name)} help={`At most ${count(highest[name])}`}>
                            <Input type="number" inputMode="numeric" min={1} max={highest[name]} step={1} className="w-28" value={draft[name]} onChange={(event) => setTyped({ ...typed, [name]: event.target.value })} />
                        </FormField>
                    ))}
                </div>
            </Card>
            <SaveBar dirty={MCP_LIMIT_NAMES.some((name) => draft[name] !== saved[name])} saving={saving} onSave={() => void save()} onDiscard={() => setTyped({})} message={hasProblem ? "Correct the limits first" : undefined} />
        </div>
    );
}

const numberColumn = (key: "requests" | "recordsRead" | "changes" | "openConnections", label: string): ColumnDef<WorkspaceUse, any> => ({
    id: key, accessorKey: key, meta: { label }, header: label, size: 150, enableSorting: true, cell: ({ row }) => <span className="tabular-nums">{count(row.original[key])}</span>,
});
const USE_COLUMNS: ColumnDef<WorkspaceUse, any>[] = [
    { id: "name", accessorKey: "name", header: "Workspace", size: 280, enableSorting: true, cell: ({ row }) => <span className="block truncate font-medium" title={row.original.name}>{row.original.name}</span> },
    { id: "isOn", header: "Module", size: 100, cell: ({ row }) => <StatusBadge tone={row.original.isOn ? "success" : "neutral"}>{row.original.isOn ? "On" : "Off"}</StatusBadge> },
    numberColumn("requests", "Requests"), numberColumn("recordsRead", "Records read"), numberColumn("changes", "Changes"), numberColumn("openConnections", "Open connections"),
];

function Use({ rows, days }: { rows: WorkspaceUse[]; days: number }) {
    return (
        <div className="space-y-2">
            <p className="text-sm text-muted-foreground">The last {days} days, for workspaces that have the module or used it. Numbers only: who did what is seen inside the workspace.</p>
            <DataTable
                columns={USE_COLUMNS} data={rows} getRowId={(row) => row.id} clientSort fixedLayout storageKey="platform-ai-apps-use" exportName="AI app use"
                mobileCard={(row) => <span className="block space-y-1 text-sm"><span className="block break-words font-medium">{row.name}</span><span className="block text-xs text-muted-foreground">{count(row.requests)} requests · {count(row.recordsRead)} records read · {count(row.changes)} changes · {count(row.openConnections)} open connections</span></span>}
                emptyState={{ title: "No workspace uses AI apps yet", description: "Turn the module on for a workspace under Workspaces.", icon: <Gauge /> }}
            />
        </div>
    );
}
