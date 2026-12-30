"use client";

import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, Shield, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { PanelHeader } from "@/components/layout/panel-header";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { RoleDialog } from "./role-dialog";
import { describeRecordAccess, describeRoleModules, isAdminRole, summarizeRoleAccess, userCountText } from "./role-summary";

interface Role {
    id: string;
    name: string;
    description?: string;
    permissions: {
        modules: Record<string, string>;
        recordAccess: string;
        isPartnerRole?: boolean;
    };
    _count?: {
        users: number;
    };
}

// Every module's level, for the tooltip on the short summary. The role window shows the same in full.
function accessDetail(permissions: Role["permissions"]) {
    const { set, notLimited, closed } = describeRoleModules(permissions);
    return [...set.map((item) => `${item.label}: ${item.text}`), ...(notLimited.length ? [`Not limited: ${notLimited.join(", ")}`] : []), ...(closed.length ? [`Not set, so no access: ${closed.join(", ")}`] : [])].join("\n");
}

// Roles as a table (second UI review, L3): one line per role with who has it, which records they
// see and a short summary of module access. The detail is in the role window, opened from the row.
export function RolesPanel({ embedded }: { embedded?: boolean }) {
    const confirm = useConfirm();
    const [roles, setRoles] = useState<Role[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [editingRole, setEditingRole] = useState<Role | null>(null);
    const [dialogOpen, setDialogOpen] = useState(false);

    const fetchRoles = useCallback(async () => {
        setLoading(true);
        setLoadError(false);
        try {
            const data = await apiFetch("/roles");
            setRoles(data);
        } catch {
            setLoadError(true);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchRoles();
    }, [fetchRoles]);

    const handleDelete = async (role: Role) => {
        const people = role._count?.users ?? 0;
        if (people) {
            toast.error(`${people === 1 ? "1 person has" : `${people} people have`} the role ${role.name}. Give them another role in Users first.`);
            return;
        }
        if (!(await confirm({ title: `Delete the role ${role.name}?`, description: "Nobody has this role. This can't be undone.", confirmLabel: "Delete role", destructive: true }))) {
            return;
        }

        try {
            await apiFetch(`/roles/${role.id}`, { method: "DELETE" });
            toast.success("Role deleted");
            fetchRoles();
        } catch (error: any) {
            toast.error(error.message || "Failed to delete role");
        }
    };

    const handleEdit = (role: Role) => {
        setEditingRole(role);
        setDialogOpen(true);
    };

    const handleCreate = () => {
        setEditingRole(null);
        setDialogOpen(true);
    };

    return (
        <div className="min-w-0">
            <PanelHeader embedded={embedded} title="Roles" description="A role sets which modules someone can use and which records they can see. Open a role to see or change every module." actions={
                <Button onClick={handleCreate}><Plus className="size-4" />Create role</Button>
            } />

            {loading ? (
                <TableSkeleton rows={5} columns={5} hasToolbar={false} />
            ) : loadError ? (
                <ErrorState variant="inline" description="The roles couldn't be loaded." onRetry={fetchRoles} />
            ) : roles.length === 0 ? (
                <EmptyState icon={<Shield />} title="No roles yet" description="A role sets what its people can use and see." action={<Button variant="outline" onClick={handleCreate}><Plus className="size-4" />Create role</Button>} />
            ) : (
                <div className="overflow-hidden rounded-xl border bg-card">
                    <Table exportName="Roles" data-phone-cards>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Role</TableHead>
                                <TableHead>People</TableHead>
                                <TableHead>Records they see</TableHead>
                                <TableHead>Module access</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {roles.map((role) => (
                                <TableRow key={role.id} className="cursor-pointer" onClick={() => handleEdit(role)}>
                                    <TableCell className="max-w-[22rem] whitespace-normal">
                                        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                                            <button type="button" className="min-w-0 break-words rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={(event) => { event.stopPropagation(); handleEdit(role); }}>{role.name}</button>
                                            {isAdminRole(role.permissions) ? <StatusBadge tone="info" label="Admin" /> : null}
                                            {role.permissions?.isPartnerRole ? <StatusBadge tone="neutral" label="Partner" /> : null}
                                        </div>
                                        {role.description ? <p className="line-clamp-1 text-xs text-muted-foreground" title={role.description}>{role.description}</p> : null}
                                    </TableCell>
                                    <TableCell data-label="People">{userCountText(role._count?.users)}</TableCell>
                                    <TableCell data-label="Records they see">{describeRecordAccess(role.permissions)}</TableCell>
                                    <TableCell data-label="Module access" className="whitespace-normal text-muted-foreground" title={accessDetail(role.permissions)}>{summarizeRoleAccess(role.permissions)}</TableCell>
                                    <TableCell className="text-right" onClick={(event) => event.stopPropagation()}>
                                        <div className="flex justify-end gap-1">
                                            <Button variant="ghost" size="icon-sm" onClick={() => handleEdit(role)} aria-label={`Edit ${role.name}`}><Pencil className="size-4" /></Button>
                                            <Button variant="ghost" size="icon-sm" className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => handleDelete(role)} aria-label={`Delete ${role.name}`}><Trash2 className="size-4" /></Button>
                                        </div>
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </div>
            )}

            <RoleDialog
                open={dialogOpen}
                onOpenChange={setDialogOpen}
                role={editingRole}
                onSuccess={() => {
                    setDialogOpen(false);
                    fetchRoles();
                }}
            />
        </div>
    );
}
