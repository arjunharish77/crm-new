"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useRouter } from "next/navigation";
import { Hash, Pencil, Plus, RotateCcw, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { SegmentedControl } from "@/components/common/page-tabs";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { PageHeader } from "@/components/layout/page-header";
import { ImportNumbersDialog } from "@/components/targets/import-numbers-dialog";
import { TargetDialog } from "@/components/targets/target-dialog";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import type { TargetView } from "@/lib/server/targets/store";
import { dayLabel } from "@/lib/targets";

const HOME = "/dashboard/settings/rewards/targets";
type Shown = "active" | "deleted";

const rewardsText = (target: TargetView) => {
    const parts = [target.weekly && target.weeklyRewards ? "weekly" : null, target.monthly && target.monthlyRewards ? "monthly" : null].filter(Boolean);
    return parts.length ? `On, ${parts.join(" and ")}` : "Off";
};

export default function TargetsSettingsPage() {
    const confirm = useConfirm();
    const router = useRouter();
    const [shown, setShown] = useUrlState<Shown>("show", "active", { allowed: ["active", "deleted"] });
    const [data, setData] = useState<{ shown: Shown; targets: TargetView[] } | null>(null);
    const [failed, setFailed] = useState(false);
    const [editing, setEditing] = useState<TargetView | "new" | null>(null);
    const [importing, setImporting] = useState(false);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            setData({ shown, targets: await apiFetch<TargetView[]>(`/targets${shown === "deleted" ? "?archived=true" : ""}`) });
        } catch { setFailed(true); }
    }, [shown]);
    useEffect(() => { void load(); }, [load]);

    const remove = async (target: TargetView) => {
        const ok = await confirm({ title: `Delete ${target.name}?`, description: "It stops counting and leaves My day. Past weeks and months stay in the report, points already given stay, and you can restore it under Deleted.", confirmLabel: "Delete", destructive: true });
        if (!ok) return;
        try {
            await apiFetch(`/targets/${target.id}`, { method: "DELETE" });
            toast.success("Target deleted");
            await load();
        } catch (error: any) { toast.error(error?.message || "The target couldn't be deleted."); }
    };
    const restore = async (target: TargetView) => {
        try {
            await apiFetch(`/targets/${target.id}/restore`, { method: "POST" });
            toast.success("Target restored");
            await load();
        } catch (error: any) { toast.error(error?.message || "The target couldn't be restored."); }
    };

    const targets = data?.shown === shown ? data.targets : null;
    const add = <Button onClick={() => setEditing("new")}><Plus className="size-4" />Add target</Button>;
    return (
        <div className="min-w-0">
            <PageHeader
                title="Targets"
                description="Weekly and monthly numbers for people and teams, counted by themselves."
                secondaryActions={<Button variant="outline" onClick={() => setImporting(true)}><Upload className="size-4" />Import numbers</Button>}
                primaryAction={add}
            />
            <div className="mb-3 flex flex-wrap items-center gap-2">
                <SegmentedControl label="Targets to show" options={[{ value: "active", label: "Active" }, { value: "deleted", label: "Deleted" }]} value={shown} onChange={setShown} />
            </div>
            {failed ? <ErrorState description="The targets couldn't be loaded." onRetry={load} />
                : !targets ? <TableSkeleton rows={4} columns={5} />
                    : !targets.length ? (shown === "deleted" ? <EmptyState title="No deleted targets" /> : <EmptyState title="No targets yet" description="Add one, such as leads converted or value won, then give people their numbers." action={add} />)
                        : (
                            <div className="overflow-hidden rounded-lg border bg-card">
                                <Table exportName="Targets">
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Target</TableHead><TableHead>Numbers for</TableHead><TableHead className="text-right">People</TableHead><TableHead>Rewards</TableHead><TableHead>{shown === "deleted" ? "Deleted" : "Runs"}</TableHead>
                                            <TableHead className="w-0 text-right"><span className="sr-only">Actions</span></TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {targets.map((target) => (
                                            <TableRow key={target.id}>
                                                <TableCell className="min-w-56 whitespace-normal">
                                                    <HoverLink href={`/dashboard/targets/${target.id}`} className="font-medium hover:underline">{target.name}</HoverLink>
                                                    <p className="text-xs text-muted-foreground">{target.counts}</p>
                                                    {target.problem ? <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs"><StatusBadge tone="warning">Can&apos;t be counted</StatusBadge>{target.problem}</p> : null}
                                                    {target.changesFrom ? <p className="mt-1 text-xs text-muted-foreground">Counts this way from {dayLabel(target.changesFrom)}</p> : null}
                                                </TableCell>
                                                <TableCell>{target.weekly && target.monthly ? "Weeks and months" : target.weekly ? "Weeks" : "Months"}</TableCell>
                                                <TableCell className="text-right tabular-nums">{target.peopleWithNumber || shown === "deleted" ? formatCount(target.peopleWithNumber) : <HoverLink href={`${HOME}/${target.id}`} className="text-primary hover:underline">Set numbers</HoverLink>}</TableCell>
                                                <TableCell>{rewardsText(target)}</TableCell>
                                                <TableCell>{shown === "deleted" ? formatWorkspaceDate(target.archivedAt) : target.endsOn ? `Until ${dayLabel(target.endsOn)}` : `Since ${dayLabel(target.startsOn)}`}</TableCell>
                                                <TableCell>
                                                    <div className="flex items-center justify-end gap-1">
                                                        {shown === "deleted" ? <Button size="sm" variant="outline" onClick={() => restore(target)}><RotateCcw className="size-4" />Restore</Button> : (
                                                            <>
                                                                <Button size="sm" variant="outline" asChild><HoverLink href={`${HOME}/${target.id}`} aria-label={`Numbers of ${target.name}`}><Hash className="size-4" />Numbers</HoverLink></Button>
                                                                <IconButton label={`Edit ${target.name}`} onClick={() => setEditing(target)}><Pencil className="size-4" /></IconButton>
                                                                <IconButton label={`Delete ${target.name}`} className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => remove(target)}><Trash2 className="size-4" /></IconButton>
                                                            </>
                                                        )}
                                                    </div>
                                                </TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                        )}
            {editing ? <TargetDialog target={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={(target, added) => { setEditing(null); if (added) router.push(`${HOME}/${target.id}`); else void load(); }} /> : null}
            {importing ? <ImportNumbersDialog target={null} onClose={() => setImporting(false)} onSaved={() => { setImporting(false); void load(); }} /> : null}
        </div>
    );
}
