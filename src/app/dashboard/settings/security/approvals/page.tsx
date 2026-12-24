"use client";

import { PageHeader } from "@/components/layout/page-header";

import Link from "next/link";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ShieldAlert, Check, X } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/providers/auth-provider";
import { EmptyState } from "@/components/common/empty-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { plainStatus } from "@/lib/display/labels";

type PrivilegedActionRequest = {
    id: string;
    actionType: "PERMISSION_TEMPLATE_UPDATE" | "CONNECTOR_SECRET_UPDATE" | "DISTRIBUTION_REASSIGNMENT" | "AI_EXTERNAL_SEND" | "CASE_MACRO_EXTERNAL_REPLY";
    targetType: string;
    targetId: string | null;
    status: "PENDING" | "APPROVED" | "REJECTED" | "EXECUTED";
    requestedBy: string;
    createdAt: string;
};

const ACTION_LABELS: Record<string, string> = {
    PERMISSION_TEMPLATE_UPDATE: "Update permission template",
    CONNECTOR_SECRET_UPDATE: "Rotate API key",
    DISTRIBUTION_REASSIGNMENT: "Reassign record owner",
    AI_EXTERNAL_SEND: "Send one-off message (AI-drafted or typed)",
    CASE_MACRO_EXTERNAL_REPLY: "Send case macro reply",
};

// Gap checklist: "privileged action controls" -- tenant-scoped half of the approval queue
// (permission template changes, API key rotation). Only appears actionable when a platform
// admin has turned on "Require a second admin's approval" on this tenant's SecurityPolicy;
// otherwise the queue just stays empty since those actions execute immediately instead.
export default function TenantPrivilegedActionsPage() {
    const { user } = useAuth();
    const [requests, setRequests] = useState<PrivilegedActionRequest[]>([]);
    const [loading, setLoading] = useState(true);
    const [actingId, setActingId] = useState<string | null>(null);

    const load = () => {
        setLoading(true);
        apiFetch<PrivilegedActionRequest[]>("/privileged-action-requests")
            .then((data) => setRequests(Array.isArray(data) ? data : []))
            .catch(() => toast.error("Failed to load privileged action requests"))
            .finally(() => setLoading(false));
    };

    useEffect(load, []);

    const approve = async (request: PrivilegedActionRequest) => {
        setActingId(request.id);
        try {
            const result = await apiFetch<{ status: string }>(`/privileged-action-requests/${request.id}/approve`, { method: "POST" });
            toast.success(result.status === "APPROVED" ? "Approved. The requester completes the rotation in API keys." : "Approved and applied");
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to approve request");
        } finally {
            setActingId(null);
        }
    };

    const reject = async (request: PrivilegedActionRequest) => {
        setActingId(request.id);
        try {
            await apiFetch(`/privileged-action-requests/${request.id}/reject`, { method: "POST" });
            toast.success("Rejected");
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to reject request");
        } finally {
            setActingId(null);
        }
    };

    return (
        <div className="min-w-0">
            <PageHeader title="Admin approvals" description={<p className="min-w-0 break-words">Sensitive admin changes waiting for a second admin. Payouts, campaigns and exports wait in <Link href="/dashboard/approvals" className="text-primary hover:underline">My work › Approvals</Link>.</p>} />

            {loading ? (
                <TableSkeleton rows={3} columns={4} hasToolbar={false} />
            ) : requests.length === 0 ? (
                <EmptyState icon={<ShieldAlert />} title="Nothing is waiting for approval" description="Permission template changes, API key rotations, reassignments and one-off messages show here when they need a second admin." />
            ) : (
                <div className="overflow-hidden rounded-xl border bg-card">
                    <Table data-phone-cards>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Change</TableHead>
                                <TableHead>Requested</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {requests.map((request) => {
                                const isOwn = request.requestedBy === user?.id;
                                return (
                                    <TableRow key={request.id}>
                                        <TableCell className="max-w-[26rem] whitespace-normal">
                                            <p className="font-medium">{ACTION_LABELS[request.actionType] ?? request.actionType}</p>
                                            {request.actionType === "CONNECTOR_SECRET_UPDATE" && request.targetId && <p className="break-all text-xs text-muted-foreground">API key: <code>{request.targetId}</code></p>}
                                        </TableCell>
                                        <TableCell data-label="Requested" className="text-muted-foreground">{formatWorkspaceDateTime(request.createdAt)}</TableCell>
                                        <TableCell data-label="Status"><StatusBadge tone={request.status === "PENDING" ? "warning" : request.status === "REJECTED" ? "danger" : "success"} label={plainStatus(request.status)} /></TableCell>
                                        <TableCell className="text-right">
                                            {request.status === "APPROVED" && request.actionType === "CONNECTOR_SECRET_UPDATE" && (
                                                isOwn ? <Button asChild size="sm" variant="outline"><Link href="/dashboard/settings/security/api-keys">Complete in API keys</Link></Button>
                                                    : <span className="text-xs text-muted-foreground">Waiting for the requester to finish</span>
                                            )}
                                            {request.status === "PENDING" && (
                                                isOwn ? (
                                                    <span className="text-xs text-muted-foreground">Waiting for another admin</span>
                                                ) : (
                                                    <div className="flex justify-end gap-1">
                                                        <Button size="sm" disabled={actingId === request.id} onClick={() => approve(request)}>
                                                            <Check className="size-3.5" />
                                                            Approve
                                                        </Button>
                                                        <Button size="sm" variant="outline" disabled={actingId === request.id} onClick={() => reject(request)}>
                                                            <X className="size-3.5" />
                                                            Reject
                                                        </Button>
                                                    </div>
                                                )
                                            )}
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
