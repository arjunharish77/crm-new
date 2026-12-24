"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2, ClipboardList } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { isWorkspaceAdmin } from "@/lib/navigation-access";
import { useAuth } from "@/providers/auth-provider";
import { EmptyState } from "@/components/common/empty-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

interface ApplyPlaybookDialogProps {
    open: boolean;
    onClose: () => void;
    leadId?: string | null;
    opportunityId?: string | null;
    targetModule: "LEAD" | "OPPORTUNITY";
    onApplied?: () => void;
}

const SETTINGS_HREF = "/dashboard/settings/automation/task-playbooks";
const SETTINGS_PATH = "Settings › Sales automation › Task playbooks";

type Playbook = { id: string; name: string; itemCount?: number };

/** What the window says when there is no playbook to choose (UI review 23 Dec 2026, W8). Settings is for admins. */
export function noPlaybooksText(targetModule: "LEAD" | "OPPORTUNITY", isAdmin: boolean) {
    return {
        title: `No task playbooks for ${targetModule === "LEAD" ? "leads" : "opportunities"} yet`,
        description: isAdmin
            ? `A playbook adds a set of follow-up tasks in one go. Add one in ${SETTINGS_PATH}, switch it on, then come back here.`
            : `A playbook adds a set of follow-up tasks in one go. Ask a workspace admin to add one in ${SETTINGS_PATH}.`,
    };
}

// "Apply task playbook" on a lead or opportunity. The playbooks are asked for only when the window
// opens, so the record page doesn't pay for them; with none to choose it says where to add one.
export function ApplyPlaybookDialog({ open, onClose, leadId, opportunityId, targetModule, onApplied }: ApplyPlaybookDialogProps) {
    const { user } = useAuth();
    const isAdmin = isWorkspaceAdmin(user as any);
    // null = still loading.
    const [playbooks, setPlaybooks] = useState<Playbook[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [playbookId, setPlaybookId] = useState("");
    const [applying, setApplying] = useState(false);
    const [result, setResult] = useState<{ taskCount: number } | null>(null);

    const load = useCallback(() => {
        setPlaybooks(null);
        setFailed(false);
        apiFetch(`/settings/task-playbooks?activeOnly=true&targetModule=${targetModule}`)
            .then((data) => {
                const list: Playbook[] = Array.isArray(data) ? data : [];
                setPlaybooks(list);
                setPlaybookId((current) => (list.some((playbook) => playbook.id === current) ? current : list[0]?.id || ""));
            })
            .catch(() => { setPlaybooks([]); setFailed(true); });
    }, [targetModule]);

    useEffect(() => {
        if (!open) return;
        setResult(null);
        load();
    }, [open, load]);

    const handleApply = async () => {
        if (!playbookId || applying) return;
        setApplying(true);
        try {
            const response = await apiFetch(`/task-playbooks/${playbookId}/apply`, {
                method: "POST",
                body: JSON.stringify({ leadId, opportunityId }),
            });
            setResult({ taskCount: Array.isArray(response?.tasks) ? response.tasks.length : 0 });
            onApplied?.();
        } catch (error: any) {
            toast.error(error?.message || "The playbook couldn't be applied");
        } finally {
            setApplying(false);
        }
    };

    const empty = !!playbooks && playbooks.length === 0 && !failed;
    const ready = !!playbooks && playbooks.length > 0 && !result;
    const none = noPlaybooksText(targetModule, isAdmin);

    return (
        <StandardDialog
            open={open}
            onClose={onClose}
            title="Apply task playbook"
            icon={<ClipboardList className="size-4" />}
            maxWidth="xs"
            actions={
                ready ? (
                    <>
                        <Button variant="outline" onClick={onClose} disabled={applying}>Cancel</Button>
                        <Button onClick={handleApply} disabled={!playbookId} isLoading={applying}>Apply playbook</Button>
                    </>
                ) : empty && isAdmin ? (
                    <>
                        <Button variant="outline" onClick={onClose}>Close</Button>
                        <Button asChild><Link href={SETTINGS_HREF} onClick={onClose}>Open Task playbooks</Link></Button>
                    </>
                ) : (
                    <Button variant={result ? "default" : "outline"} onClick={onClose}>{result ? "Done" : "Close"}</Button>
                )
            }
        >
            {!playbooks ? (
                <p role="status" className="py-3 text-sm text-muted-foreground">Loading playbooks…</p>
            ) : failed ? (
                <div role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm">
                    <span>The playbooks couldn&apos;t be loaded.</span>
                    <Button variant="outline" size="sm" onClick={load}>Try again</Button>
                </div>
            ) : empty ? (
                <EmptyState variant="inline" icon={<ClipboardList />} title={none.title} description={none.description} />
            ) : result ? (
                <p role="status" className="flex items-center gap-2 py-2 text-sm">
                    <CheckCircle2 className="size-4 shrink-0 text-status-success-foreground" aria-hidden />
                    {result.taskCount === 1 ? "1 task was added." : `${result.taskCount} tasks were added.`}
                </p>
            ) : (
                <div className="space-y-1.5 pb-1">
                    <Label htmlFor="apply-playbook">Playbook</Label>
                    <Select value={playbookId} onValueChange={setPlaybookId}>
                        <SelectTrigger id="apply-playbook" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            {playbooks.map((playbook) => (
                                <SelectItem key={playbook.id} value={playbook.id}>
                                    {playbook.name} ({playbook.itemCount ?? 0} {playbook.itemCount === 1 ? "task" : "tasks"})
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </div>
            )}
        </StandardDialog>
    );
}
