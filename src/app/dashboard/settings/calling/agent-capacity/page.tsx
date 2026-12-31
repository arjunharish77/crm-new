"use client";
import { ModuleGate } from "@/components/common/module-gate";

import { PageHeader } from "@/components/layout/page-header";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Circle, Coffee, CircleOff } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/common/empty-state";
import { Switch } from "@/components/ui/switch";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";

type AgentRow = {
    userId: string;
    name: string;
    email: string;
    status: "ONLINE" | "OFFLINE" | "BREAK";
    away?: boolean;
    workingHours: { enabled?: boolean; start?: string; end?: string };
    dailyCallCap: number | null;
    maxSimultaneousAssignments: number | null;
    callsToday: number;
    openTaskWorkload: number;
    isOverCallCap: boolean;
    isOverAssignmentCap: boolean;
    isWithinWorkingHours: boolean;
};

const STATUS_META = {
    ONLINE: { label: "Online", icon: Circle, className: "text-status-success-foreground" },
    BREAK: { label: "On break", icon: Coffee, className: "text-status-warning-foreground" },
    OFFLINE: { label: "Offline", icon: CircleOff, className: "text-muted-foreground" },
} as const;

function AgentAvailabilitySettingsPageContent() {
    const [agents, setAgents] = useState<AgentRow[]>([]);
    const [loadError, setLoadError] = useState(false);
    const [loading, setLoading] = useState(true);

    const load = () => {
        setLoading(true);
        setLoadError(false);
        apiFetch<AgentRow[]>("/agent-availability")
            .then((data) => setAgents(Array.isArray(data) ? data : []))
            .catch(() => setLoadError(true))
            .finally(() => setLoading(false));
    };

    useEffect(load, []);

    const updateAgent = async (userId: string, patch: Record<string, unknown>) => {
        try {
            await apiFetch(`/agent-availability/${userId}`, { method: "PATCH", body: JSON.stringify(patch) });
            setAgents((current) => current.map((a) => (a.userId === userId ? { ...a, ...patch } as AgentRow : a)));
            toast.success("Availability updated");
        } catch (error: any) {
            toast.error(error?.message || "Failed to update availability");
        }
    };

    return (
        <div className="min-w-0">
            <PageHeader title="Agent capacity" description="Who can take calls, when, and how much work the CRM gives them by itself. Changes save as you make them." />
            {/* Owner decision, 27 Dec 2026 (lib/server/agent-limits.ts applies it). */}
            <p className="mb-3 max-w-3xl text-sm text-muted-foreground">
                Working hours and the two limits count when the CRM chooses a person by itself: assignment rules, auto-assign in a task queue, new cases in a case queue, incoming calls and a voice bot&apos;s hand-over.
                People can still make calls, and be given work, by hand. If nobody is free, the limits are ignored. An empty box means no limit. Hours are in your workspace&apos;s time zone.
            </p>

            {loading ? (
                <p className="text-sm text-muted-foreground">Loading…</p>
            ) : loadError ? (
                <div role="alert" className="rounded-lg border p-4 text-sm">Unable to load agent availability. <Button variant="outline" size="sm" onClick={load}>Retry</Button></div>
            ) : agents.length === 0 ? (
                <div className="rounded-lg border bg-card"><EmptyState variant="inline" title="No agents found" description="People who can take calls show here." /></div>
            ) : (
                // One header row, one line per person; the boxes are named for screen readers per row.
                <div className="overflow-hidden rounded-lg border bg-card">
                    {/* Tighter side padding than other tables, so the five columns fit a 1366 px laptop. */}
                    <Table className="[&_td]:px-2 [&_th]:px-2 [&_td:first-child]:pl-3 [&_th:first-child]:pl-3">
                        <TableHeader>
                            <TableRow>
                                <TableHead>Person</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead>Working hours</TableHead>
                                <TableHead>Most calls a day</TableHead>
                                <TableHead>Most open tasks at once</TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {agents.map((agent) => {
                                const Meta = STATUS_META[agent.status];
                                const Icon = Meta.icon;
                                return (
                                    <TableRow key={agent.userId}>
                                        <TableCell className="max-w-0 w-full" title={`${agent.name} · ${agent.email}`}>
                                            <p className="truncate font-medium">{agent.name}</p>
                                            <p className="truncate text-xs text-muted-foreground">{agent.email}</p>
                                        </TableCell>
                                        <TableCell>
                                            <Select value={agent.status} onValueChange={(value) => updateAgent(agent.userId, { status: value })}>
                                                <SelectTrigger aria-label={`Status for ${agent.name}`} className="w-32">
                                                    <SelectValue>
                                                        <span className="flex items-center gap-1.5">
                                                            <Icon className={`size-3 fill-current ${Meta.className}`} />
                                                            {Meta.label}
                                                        </span>
                                                    </SelectValue>
                                                </SelectTrigger>
                                                <SelectContent>
                                                    {(Object.keys(STATUS_META) as Array<keyof typeof STATUS_META>).map((key) => (
                                                        <SelectItem key={key} value={key}>
                                                            {STATUS_META[key].label}
                                                        </SelectItem>
                                                    ))}
                                                </SelectContent>
                                            </Select>
                                            {agent.away ? <span className="ml-1.5 text-xs text-muted-foreground" title="Online, but not using the CRM right now: not asked to call new leads">Away</span> : null}
                                        </TableCell>
                                        <TableCell>
                                            <div className="flex items-center gap-1.5">
                                                <Switch
                                                    aria-label={`Enable working hours for ${agent.name}`}
                                                    checked={agent.workingHours?.enabled ?? false}
                                                    onCheckedChange={(checked) =>
                                                        updateAgent(agent.userId, { workingHours: { ...agent.workingHours, enabled: checked } })
                                                    }
                                                />
                                                <Input
                                                    type="time"
                                                    className="w-32"
                                                    disabled={!agent.workingHours?.enabled}
                                                    aria-label={`Working hours start for ${agent.name}`}
                                                    defaultValue={agent.workingHours?.start ?? "09:00"}
                                                    onBlur={(e) => {
                                                        if (e.target.value === (agent.workingHours?.start ?? "09:00")) return;
                                                        updateAgent(agent.userId, { workingHours: { ...agent.workingHours, start: e.target.value } });
                                                    }}
                                                />
                                                <Input
                                                    type="time"
                                                    className="w-32"
                                                    disabled={!agent.workingHours?.enabled}
                                                    aria-label={`Working hours end for ${agent.name}`}
                                                    defaultValue={agent.workingHours?.end ?? "18:00"}
                                                    onBlur={(e) => {
                                                        if (e.target.value === (agent.workingHours?.end ?? "18:00")) return;
                                                        updateAgent(agent.userId, { workingHours: { ...agent.workingHours, end: e.target.value } });
                                                    }}
                                                />
                                                {agent.workingHours?.enabled && (
                                                    <Badge variant={agent.isWithinWorkingHours ? "outline" : "secondary"}>
                                                        {agent.isWithinWorkingHours ? "In hours" : "Outside hours"}
                                                    </Badge>
                                                )}
                                            </div>
                                        </TableCell>
                                        <TableCell>
                                            <div className="flex items-center gap-1.5">
                                                <Input
                                                    type="number"
                                                    min={0}
                                                    className="w-20"
                                                    placeholder="None"
                                                    aria-label={`Daily call cap for ${agent.name}`}
                                                    defaultValue={agent.dailyCallCap ?? ""}
                                                    onBlur={(e) => { if (e.target.value !== String(agent.dailyCallCap ?? "")) updateAgent(agent.userId, { dailyCallCap: e.target.value }); }}
                                                />
                                                <Badge variant={agent.isOverCallCap ? "destructive" : "outline"}>{agent.callsToday} today</Badge>
                                            </div>
                                        </TableCell>
                                        <TableCell>
                                            <div className="flex items-center gap-1.5">
                                                <Input
                                                    type="number"
                                                    min={0}
                                                    className="w-20"
                                                    placeholder="None"
                                                    aria-label={`Max simultaneous assignments for ${agent.name}`}
                                                    defaultValue={agent.maxSimultaneousAssignments ?? ""}
                                                    onBlur={(e) => { if (e.target.value !== String(agent.maxSimultaneousAssignments ?? "")) updateAgent(agent.userId, { maxSimultaneousAssignments: e.target.value }); }}
                                                />
                                                <Badge variant={agent.isOverAssignmentCap ? "destructive" : "outline"}>{agent.openTaskWorkload} open</Badge>
                                            </div>
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                </div>
            )}
        </div>
    );
}

export default function AgentAvailabilitySettingsPage() {
    return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><AgentAvailabilitySettingsPageContent /></ModuleGate>;
}
