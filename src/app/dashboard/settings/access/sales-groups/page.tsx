"use client";

import { PageHeader } from "@/components/layout/page-header";

import { useEffect, useState, useCallback, useMemo } from "react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceRelativeTime } from "@/lib/date-format";
import { ColumnDef } from "@tanstack/react-table";
import { Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import { SalesGroupDialog } from "./sales-group-dialog";
import { ManageMembersDialog } from "./manage-members-dialog";
import { DataTable } from "@/components/ui/data-table";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useConfirmDelete } from "@/components/common/used-by-note";
import { ErrorState } from "@/components/common/error-state";

const NO_TEMPLATE_VALUE = "__none__";

export default function SalesGroupsPage() {
    const confirmDelete = useConfirmDelete();
    const [groups, setGroups] = useState<any[]>([]);
    const [loadError, setLoadError] = useState(false);
    const [loading, setLoading] = useState(true);
    const [selectedGroup, setSelectedGroup] = useState<any>(null);
    const [templates, setTemplates] = useState<any[]>([]);
    const [manageMembersOpen, setManageMembersOpen] = useState(false);

    const fetchGroups = useCallback(async () => {
        setLoading(true);
        setLoadError(false);
        try {
            const data = await apiFetch("/sales-groups");
            setGroups(data);
            if (selectedGroup?.id) {
                const refreshed = (Array.isArray(data) ? data : []).find((group: any) => group.id === selectedGroup.id);
                if (refreshed) {
                    setSelectedGroup(refreshed);
                }
            }
        } catch (error) {
            setLoadError(true);
        } finally {
            setLoading(false);
        }
    }, [selectedGroup?.id]);

    useEffect(() => {
        fetchGroups();
        apiFetch("/permission-templates").then((data) => setTemplates(Array.isArray(data) ? data : [])).catch(() => setTemplates([]));
    }, [fetchGroups]);

    const updateGroupTemplate = async (group: any, permissionTemplateId: string) => {
        try {
            await apiFetch(`/sales-groups/${group.id}`, {
                method: "PATCH",
                body: JSON.stringify({ permissionTemplateId: permissionTemplateId || null }),
            });
            toast.success("Permission template updated");
            fetchGroups();
        } catch (error: any) {
            toast.error(error.message || "The permission template couldn't be changed");
        }
    };

    const handleDelete = async (id: string) => {
        if (!(await confirmDelete("salesGroup", id, { title: "Delete this sales group?", description: "Everyone in it is removed from the group.", confirmLabel: "Delete group" }, "All of these go on without this group."))) return;
        try {
            await apiFetch(`/sales-groups/${id}`, { method: "DELETE" });
            toast.success("Sales group deleted");
            fetchGroups();
        } catch (error) {
            toast.error("The group couldn't be deleted");
        }
    };

    const handleManageMembers = (group: any) => {
        setSelectedGroup(group);
        setManageMembersOpen(true);
    };

    const columns = useMemo<ColumnDef<any, any>[]>(() => [
        {
            accessorKey: 'name',
            header: 'Group name',
            size: 280,
            cell: ({ row }) => (
                <div className="flex min-w-0 flex-col">
                    <span className="text-sm font-medium">{row.original.name}</span>
                    {row.original.description && (
                        <span className="max-w-[300px] truncate text-xs text-muted-foreground">
                            {row.original.description}
                        </span>
                    )}
                </div>
            )
        },
        {
            id: 'members',
            header: 'Members',
            size: 190,
            cell: ({ row }) => {
                const members = row.original.members || [];
                const count = row.original._count?.members || 0;
                const visibleMembers = members.slice(0, 4);

                return (
                    <div className="flex items-center gap-3">
                        <div className="flex -space-x-2">
                            {visibleMembers.map((member: any) => (
                                <Tooltip key={member.id}>
                                    <TooltipTrigger asChild>
                                        <Avatar className="size-6 border-2 border-background bg-primary/20 text-[11px] font-semibold text-primary">
                                            <AvatarFallback>{member.user.name?.charAt(0) ?? "U"}</AvatarFallback>
                                        </Avatar>
                                    </TooltipTrigger>
                                    <TooltipContent>{member.user.name}</TooltipContent>
                                </Tooltip>
                            ))}
                        </div>
                        <span className="text-xs text-muted-foreground">{count} {count === 1 ? "member" : "members"}</span>
                    </div>
                )
            }
        },
        {
            accessorKey: 'permissionTemplateId',
            header: 'Permission template',
            size: 240,
            cell: ({ row }) => (
                <div onClick={(event) => event.stopPropagation()}>
                    <Select
                        value={row.original.permissionTemplateId ?? NO_TEMPLATE_VALUE}
                        onValueChange={(value) => updateGroupTemplate(row.original, value === NO_TEMPLATE_VALUE ? "" : value)}
                    >
                        <SelectTrigger aria-label={`Permission template for ${row.original.name}`} size="sm" className="w-full min-w-[210px]">
                            <SelectValue placeholder="No template" />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value={NO_TEMPLATE_VALUE}>No template</SelectItem>
                        {templates.map((template) => (
                            <SelectItem key={template.id} value={template.id}>{template.name}</SelectItem>
                        ))}
                        </SelectContent>
                    </Select>
                </div>
            )
        },
        {
            accessorKey: 'createdAt',
            header: 'Created',
            size: 150,
            cell: ({ row }) => (
                <span className="text-sm text-muted-foreground">
                    {formatWorkspaceRelativeTime(row.original.createdAt)}
                </span>
            )
        }
    ], [templates, updateGroupTemplate]);

    return (
        <div className="min-w-0">
            <PageHeader title="Sales groups" description="Extra groupings across teams, for assignment rules, permission templates and reports." primaryAction={<SalesGroupDialog onSuccess={fetchGroups} />} />
            {loadError && <ErrorState variant="inline" description="The sales groups couldn't be loaded." onRetry={fetchGroups} />}

            <div hidden={loadError} className="min-w-0 overflow-hidden rounded-xl border border-border bg-card">
                <DataTable exportName="Sales groups"
                    storageKey="sales-groups-table"
                    data={groups}
                    columns={columns}
                    loading={loading}
                    getRowId={(row) => row.id}
                    rowActions={(group) => (
                        <div className="flex justify-end gap-1">
                            <Button variant="ghost" size="sm" onClick={() => handleManageMembers(group)}>
                                <Users className="size-4" />
                                Members
                            </Button>
                            <Button aria-label={`Delete ${group.name}`} variant="ghost" size="icon-sm" className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => handleDelete(group.id)}>
                                <Trash2 className="size-4" />
                            </Button>
                        </div>
                    )}
                    mobileCard={(group) => (
                        <div className="space-y-0.5">
                            <p className="break-words font-medium">{group.name}</p>
                            {group.description ? <p className="line-clamp-2 text-sm text-muted-foreground">{group.description}</p> : null}
                            <p className="text-xs text-muted-foreground">
                                {group._count?.members || 0} member{group._count?.members === 1 ? "" : "s"} · {templates.find((template) => template.id === group.permissionTemplateId)?.name ?? "No template"}
                            </p>
                        </div>
                    )}
                    emptyState={{
                        icon: <Users className="size-10 text-muted-foreground opacity-50" />,
                        title: "No sales groups yet",
                        description: "A sales group pools people across teams for assignment rules and reports.",
                    }}
                />
            </div>

            {selectedGroup && (
                <ManageMembersDialog
                    open={manageMembersOpen}
                    onOpenChange={setManageMembersOpen}
                    group={selectedGroup}
                    onSuccess={fetchGroups}
                />
            )}
        </div>
    );
}
