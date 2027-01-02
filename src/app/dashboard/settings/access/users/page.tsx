"use client";

import { QueueExportButton } from "@/components/exports/queue-export-button";
import { PageHeader } from "@/components/layout/page-header";

import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { apiFetch } from "@/lib/api";
import { HandOverDialog } from "./hand-over-dialog";
import { ColumnDef } from "@tanstack/react-table";
import { ArrowRightLeft, Copy, MailX, MoreHorizontal, KeyRound, Laptop, LockOpen, Pencil, Send, Shield, ShieldOff, UserCheck, UserPlus, UserSearch, UserX, Users } from "lucide-react";
import { Input } from "@/components/ui/input";
import { DataTable } from "@/components/ui/data-table";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button, Button as IconButton } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { toast } from "sonner";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime, formatWorkspaceTime } from "@/lib/date-format";
import { User } from "@/types/user";
import { InviteUserDialog } from "./invite-user-dialog";
import { EditUserDialog } from "./edit-user-dialog";
import { BulkActionsToolbar } from "@/components/bulk-actions/bulk-toolbar";
import { BulkAssignManagerDialog } from "./bulk-assign-manager-dialog";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useConfirm } from "@/components/common/dialogs-provider";
import { PhoneText } from "@/components/common/phone-text";
import { plainStatus } from "@/lib/display/labels";
import { StatusBadge } from "@/components/common/status-badge";
import { ErrorState } from "@/components/common/error-state";
import { showBulkResult } from "@/lib/bulk-selection";
import { useAuth } from "@/providers/auth-provider";

// WP-10: per-user onboarding state for admins (GET /api/users/access-status).
type InvitationState = { id: string; status: "PENDING" | "EXPIRED" | "ACCEPTED" | "REVOKED" | "SUPERSEDED"; expiresAt: string; invitedAt: string; delivery: "NOT_SENT" | "QUEUED" | "SENT" | "FAILED" | null };
type AccessState = { userId: string; mustChangePassword: boolean; mustChangePasswordSetAt: string | null; invitation: InvitationState | null };

/** Who can't sign in at some place at present, after too many wrong passwords or codes. */
type SignInLock = { userId: string; until: string; kind: "PASSWORD" | "CODE" };

function accessBadges(state: AccessState | undefined, lock?: SignInLock) {
    const badges: { label: string; title: string }[] = [];
    if (lock) badges.push({ label: `Locked until ${formatWorkspaceTime(lock.until)}`, title: lock.kind === "CODE" ? "Too many wrong two-factor codes. Unlock them from the menu." : "Too many wrong passwords. They can still sign in from another place, or unlock them from the menu." });
    if (!state) return badges;
    if (state.mustChangePassword) badges.push({ label: "Password change pending", title: state.mustChangePasswordSetAt ? `Temporary password set ${formatWorkspaceDateTime(state.mustChangePasswordSetAt)}` : "Temporary password not yet replaced" });
    const invitation = state.invitation;
    if (invitation?.status === "PENDING") {
        const delivery = invitation.delivery === "NOT_SENT" ? " (email not sent)" : invitation.delivery === "FAILED" ? " (email failed)" : "";
        badges.push({ label: `Invited${delivery}`, title: `Link valid until ${formatWorkspaceDateTime(invitation.expiresAt)}` });
    } else if (invitation?.status === "EXPIRED") badges.push({ label: "Invitation expired", title: `Expired ${formatWorkspaceDateTime(invitation.expiresAt)}` });
    else if (invitation?.status === "REVOKED") badges.push({ label: "Invitation revoked", title: "No link works; resend to invite again" });
    return badges;
}

export default function UsersPage() {
    const confirm = useConfirm();
    const { user: me } = useAuth();
    const [users, setUsers] = useState<User[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [sessionsError, setSessionsError] = useState(false);
    const [dialogOpen, setDialogOpen] = useState(false);
    const [editDialogOpen, setEditDialogOpen] = useState(false);
    const [userToEdit, setUserToEdit] = useState<User | null>(null);
    const [selectedRows, setSelectedRows] = useState<string[]>([]);
    const [isAllSelected, setIsAllSelected] = useState(false);
    const [deactivating, setDeactivating] = useState(false);
    const deactivationPending = useRef(false);
    const [handOver, setHandOver] = useState<{ id: string; name: string } | null>(null);
    const [totalItems, setTotalItems] = useState(0);
    const [sessionsFor, setSessionsFor] = useState<User | null>(null);
    const [sessions, setSessions] = useState<any[]>([]);
    const [loadingSessions, setLoadingSessions] = useState(false);
    const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);
    const [resettingMfaId, setResettingMfaId] = useState<string | null>(null);
    const [generatingResetLinkId, setGeneratingResetLinkId] = useState<string | null>(null);
    const [resetLink, setResetLink] = useState<{ userName: string; url: string; expiresAt: string } | null>(null);
    const [accessStates, setAccessStates] = useState<Record<string, AccessState>>({});
    const [locks, setLocks] = useState<Record<string, SignInLock>>({});
    const [unlockingId, setUnlockingId] = useState<string | null>(null);
    const [invitationBusyId, setInvitationBusyId] = useState<string | null>(null);

    const fetchAccessStates = useCallback(async () => {
        try {
            const data = await apiFetch<{ users: AccessState[]; locks?: SignInLock[] }>("/users/access-status");
            setLocks(Object.fromEntries((data?.locks ?? []).map((lock) => [lock.userId, lock])));
            setAccessStates(Object.fromEntries((data?.users ?? []).map((state) => [state.userId, state])));
        } catch {
            setAccessStates({});
            setLocks({});
        }
    }, []);

    const fetchUsers = useCallback(async () => {
        setLoading(true);
        setLoadError(false);
        try {
            const data = await apiFetch<User[]>("/users");
            const loadedUsers = Array.isArray(data) ? data : [];
            setUsers(loadedUsers);
            setTotalItems(loadedUsers.length);
        } catch (error: any) {
            setLoadError(true);
            console.error("Users fetch error:", error);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchUsers();
        fetchAccessStates();
    }, [fetchUsers, fetchAccessStates]);

    const resendInvitation = async (user: User) => {
        setInvitationBusyId(user.id);
        try {
            const result = await apiFetch<{ invitation: InvitationState }>(`/admin/users/${user.id}/invitation`, { method: "POST" });
            const delivery = result?.invitation?.delivery;
            if (delivery === "SENT" || delivery === "QUEUED") toast.success("New invitation sent. The previous link no longer works.");
            else if (delivery === "FAILED") toast.error("New invitation created, but the email couldn't be sent. The previous link no longer works.");
            else toast.success("New invitation created. Invitation emails aren't switched on yet, so nothing was sent. The previous link no longer works.");
            fetchAccessStates();
        } catch (error: any) {
            toast.error(error?.message || "Failed to resend the invitation");
        } finally {
            setInvitationBusyId(null);
        }
    };

    const revokeInvitation = async (user: User) => {
        if (!(await confirm({ title: `Revoke the invitation for ${user.name || user.email}?`, description: "The link in their email stops working. You can send a new invitation later.", confirmLabel: "Revoke invitation", destructive: true }))) return;
        setInvitationBusyId(user.id);
        try {
            await apiFetch(`/admin/users/${user.id}/invitation`, { method: "DELETE" });
            toast.success("Invitation revoked");
            fetchAccessStates();
        } catch (error: any) {
            toast.error(error?.message || "Failed to revoke the invitation");
        } finally {
            setInvitationBusyId(null);
        }
    };

    const handleEdit = (user: User) => {
        setUserToEdit(user);
        setEditDialogOpen(true);
    };

    const viewSessions = async (user: User) => {
        setSessionsFor(user);
        setLoadingSessions(true);
        setSessions([]);
        setSessionsError(false);
        try {
            const data = await apiFetch<any[]>(`/admin/users/${user.id}/sessions`);
            setSessions(Array.isArray(data) ? data : []);
        } catch (error: any) {
            setSessionsError(true);
        } finally {
            setLoadingSessions(false);
        }
    };

    const revokeUserSession = async (sessionId: string) => {
        if (!sessionsFor) return;
        setRevokingSessionId(sessionId);
        try {
            await apiFetch(`/admin/users/${sessionsFor.id}/sessions/${sessionId}`, { method: "DELETE" });
            toast.success("Session revoked");
            viewSessions(sessionsFor);
        } catch (error: any) {
            toast.error(error?.message || "Failed to revoke session");
        } finally {
            setRevokingSessionId(null);
        }
    };

    const resetUserMfa = async (user: User) => {
        if (!(await confirm({ title: `Reset two-factor for ${user.name || user.email}?`, description: "They'll need to set it up again. Their backup codes and remembered devices are cleared.", confirmLabel: "Reset two-factor", destructive: true }))) return;
        setResettingMfaId(user.id);
        try {
            await apiFetch(`/admin/users/${user.id}/mfa/reset`, { method: "POST" });
            toast.success("Two-factor sign-in reset. They can sign in with their password and set it up again.");
        } catch (error: any) {
            toast.error(error?.message || "Failed to reset MFA");
        } finally {
            setResettingMfaId(null);
        }
    };

    const unlockUser = async (user: User) => {
        setUnlockingId(user.id);
        try {
            await apiFetch(`/admin/users/${user.id}/unlock`, { method: "POST" });
            toast.success(`${user.name || user.email} can try to sign in again`);
            fetchAccessStates();
        } catch (error: any) {
            toast.error(error?.message || "The account couldn't be unlocked. Try again.");
        } finally {
            setUnlockingId(null);
        }
    };

    const generatePasswordResetLink = async (user: User) => {
        setGeneratingResetLinkId(user.id);
        try {
            const result = await apiFetch<{ token: string; expiresAt: string }>(`/admin/users/${user.id}/password-reset-token`, { method: "POST" });
            setResetLink({
                userName: user.name || user.email,
                url: `${window.location.origin}/reset-password?token=${result.token}`,
                expiresAt: result.expiresAt,
            });
        } catch (error: any) {
            toast.error(error?.message || "Failed to generate reset link");
        } finally {
            setGeneratingResetLinkId(null);
        }
    };

    const handleDeactivate = async (ids: string[]) => {
        if (deactivationPending.current) return;
        // The people who can be: not those already switched off, and not yourself.
        const targets = [...new Set(ids)].filter((id) => id !== me?.id && users.find((user) => user.id === id)?.status !== "INACTIVE");
        if (!targets.length) {
            toast.info(ids.includes(String(me?.id)) ? "You can't deactivate your own account." : "They're already deactivated.");
            return;
        }
        if (!(await confirm({
            title: `Deactivate ${targets.length === 1 ? users.find((user) => user.id === targets[0])?.name || "this user" : `${targets.length} users`}?`,
            description: targets.length === 1 ? "They can't sign in until they're reactivated. Next you can give their leads and open work to someone else." : "They can't sign in until they're reactivated. Their leads and open work stay with them until you hand them over (More actions › Hand over records).",
            confirmLabel: "Deactivate",
            destructive: true,
        }))) return;

        deactivationPending.current = true;
        setDeactivating(true);
        try {
            const results = await Promise.allSettled(targets.map(id =>
                apiFetch(`/users/${id}`, {
                    method: "PATCH",
                    body: JSON.stringify({ status: "INACTIVE" }),
                })
            ));
            const failedIds = targets.filter((_, index) => results[index].status === "rejected");
            const nameOf = (id: string) => { const user = users.find((item) => item.id === id); return user?.name || user?.email || "A user"; };
            await fetchUsers();
            setSelectedRows(failedIds);
            setIsAllSelected(false);
            showBulkResult({
                done: "deactivated",
                succeeded: targets.length - failedIds.length,
                noun: ["user", "users"],
                failures: targets.flatMap((id, index) => { const result = results[index]; return result.status === "rejected" ? [{ label: nameOf(id), reason: (result.reason as Error)?.message }] : []; }),
            });
            // One person left: what they had is the next question, unless they had nothing.
            if (targets.length === 1 && !failedIds.length) {
                const answer = await apiFetch<{ counts: Record<string, number> }>(`/admin/users/${targets[0]}/handover`).catch(() => null);
                if (answer && Object.values(answer.counts).some(Boolean)) setHandOver({ id: targets[0], name: nameOf(targets[0]) });
            }
        } finally {
            deactivationPending.current = false;
            setDeactivating(false);
        }
    };

    const handleReactivate = async (user: User) => {
        if (!(await confirm({ title: `Reactivate ${user.name || user.email}?`, description: "They can sign in again with their old password, and count as a user in your plan.", confirmLabel: "Reactivate" }))) return;
        try {
            await apiFetch(`/users/${user.id}`, { method: "PATCH", body: JSON.stringify({ status: "ACTIVE" }) });
            toast.success(`${user.name || user.email} can sign in again`);
            await fetchUsers();
        } catch (error: any) {
            toast.error(error?.message || "Couldn't reactivate this user");
        }
    };

    const handleSelectAllFiltered = () => {
        setSelectedRows(users.map((user) => user.id));
        setIsAllSelected(true);
        toast.success(`All ${totalItems} users selected`);
    };

    const clearSelection = () => {
        setSelectedRows([]);
        setIsAllSelected(false);
    };

    // Edit and the menu, the same in the table and on the phone card.
    const userActions = (user: User) => (
        <>
            <Button variant="ghost" size="sm" onClick={() => handleEdit(user)}><Pencil className="size-4" /><span className="max-md:sr-only">Edit</span></Button>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon-sm" aria-label={`More actions for ${user.name || user.email}`}><MoreHorizontal className="size-4" /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    <DropdownMenuItem asChild><HoverLink href={`/dashboard/settings/access/review?user=${encodeURIComponent(user.id)}`}><UserSearch className="size-4" />What can they see?</HoverLink></DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => viewSessions(user)}><Laptop className="size-4" />View active sessions</DropdownMenuItem>
                    <DropdownMenuItem disabled={generatingResetLinkId === user.id} onSelect={() => generatePasswordResetLink(user)}><KeyRound className="size-4" />Generate password reset link</DropdownMenuItem>
                    {accessStates[user.id]?.invitation && accessStates[user.id]?.invitation?.status !== "ACCEPTED" && user.status === 'ACTIVE' ? (
                        <DropdownMenuItem disabled={invitationBusyId === user.id} onSelect={() => resendInvitation(user)}><Send className="size-4" />Resend invitation</DropdownMenuItem>
                    ) : null}
                    {accessStates[user.id]?.invitation && ["PENDING", "EXPIRED"].includes(accessStates[user.id]?.invitation?.status ?? "") ? (
                        <DropdownMenuItem disabled={invitationBusyId === user.id} onSelect={() => revokeInvitation(user)}><MailX className="size-4" />Revoke invitation</DropdownMenuItem>
                    ) : null}
                    {locks[user.id] && <DropdownMenuItem disabled={unlockingId === user.id} onSelect={() => unlockUser(user)}><LockOpen className="size-4" />Unlock</DropdownMenuItem>}
                    <DropdownMenuItem disabled={resettingMfaId === user.id} onSelect={() => resetUserMfa(user)}><ShieldOff className="size-4" />Reset two-factor sign-in</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setHandOver({ id: user.id, name: user.name || user.email })}><ArrowRightLeft className="size-4" />Hand over records</DropdownMenuItem>
                    {user.status === 'INACTIVE' && <DropdownMenuItem onSelect={() => handleReactivate(user)}><UserCheck className="size-4" />Reactivate user</DropdownMenuItem>}
                    {user.status === 'ACTIVE' && user.id !== me?.id && <DropdownMenuItem disabled={deactivating} onSelect={() => handleDeactivate([user.id])}><UserX className="size-4" />Deactivate user</DropdownMenuItem>}
                </DropdownMenuContent>
            </DropdownMenu>
        </>
    );

    const columns = useMemo<ColumnDef<User, any>[]>(() => [
        {
            accessorKey: 'name',
            header: 'User',
            size: 260,
            cell: ({ row }) => (
                <div className="flex w-full items-center gap-2.5">
                    <Avatar className="size-7 bg-primary/10 text-xs font-bold text-primary">
                        <AvatarFallback>
                            {(row.original.name || row.original.email || "?").charAt(0).toUpperCase()}
                        </AvatarFallback>
                    </Avatar>
                    <div className="min-w-0 overflow-hidden">
                        <div className="truncate text-sm font-bold leading-tight text-foreground">
                            {row.original.name || "Unnamed user"}
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                            {row.original.email}{row.original.phone ? <> · <PhoneText value={row.original.phone} /></> : null}
                        </div>
                    </div>
                </div>
            ),
        },
        {
            accessorKey: 'role',
            header: 'Role',
            size: 160,
            cell: ({ row }) => (
                row.original.role ? (
                    <Badge variant="outline" className="border-secondary/20 bg-secondary/10 text-secondary">
                        <Shield className="size-3.5" />
                        {row.original.role.name}
                    </Badge>
                ) : <span className="text-xs text-muted-foreground">-</span>
            ),
        },
        {
            accessorKey: 'team',
            header: 'Team',
            size: 150,
            cell: ({ row }) => (
                <span className="text-sm text-muted-foreground">
                    {row.original.team?.name || "Unassigned"}
                </span>
            ),
        },
        {
            accessorKey: 'status',
            header: 'Status',
            size: 120,
            cell: ({ row }) => {
                const status = row.original.status;
                const isActive = status === 'ACTIVE';
                return (
                    <div className="flex flex-col items-start gap-1">
                        <Badge
                            variant="outline"
                            className={
                                isActive
                                    ? "border-primary/20 bg-primary/10 text-primary"
                                    : "border-border bg-muted text-muted-foreground"
                            }
                        >
                            {plainStatus(status)}
                        </Badge>
                        {accessBadges(accessStates[row.original.id], locks[row.original.id]).map((badge) => (
                            <span key={badge.label} title={badge.title} className="text-xs text-muted-foreground">{badge.label}</span>
                        ))}
                    </div>
                );
            },
        },
        {
            accessorKey: 'lastLoginAt',
            header: 'Last login',
            size: 170,
            cell: ({ row }) => (
                <span className="text-xs text-muted-foreground">
                    {row.original.lastLoginAt ? formatWorkspaceDateTime(row.original.lastLoginAt) : 'Never'}
                </span>
            ),
        },
    ], [accessStates, locks]);

    const [assignManagerDialogOpen, setAssignManagerDialogOpen] = useState(false);

    return (
        <div className="min-w-0">
            <PageHeader title="Users" description="Invite people, change their role and team, and turn off accounts."
                secondaryActions={<QueueExportButton moduleName="USERS" label="Export" variant="outline" selectedIds={selectedRows} totalItems={totalItems} />}
                primaryAction={<Button onClick={() => setDialogOpen(true)}><UserPlus className="size-4" />Invite user</Button>}
            />
            {loadError && <ErrorState variant="inline" description="The users couldn't be loaded." onRetry={fetchUsers} />}

            <div hidden={loadError} className="flex w-full min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card">
                <DataTable
                    storageKey="admin-users-table"
                    data={users}
                    columns={columns}
                    loading={loading}
                    getRowId={(row) => row.id}
                    enableRowSelection
                    rowSelectionIds={selectedRows}
                    onRowSelectionIdsChange={(ids) => {
                        setSelectedRows(ids);
                        if (isAllSelected) setIsAllSelected(false);
                    }}
                    totalItems={totalItems}
                    isAllSelected={isAllSelected}
                    onSelectAllFiltered={handleSelectAllFiltered}
                    onClearSelection={clearSelection}
                    rowActions={userActions}
                    mobileCard={(user) => (
                        <div className="space-y-1.5">
                            <div className="flex min-w-0 items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <p className="truncate text-sm font-medium">{user.name || "Unnamed user"}</p>
                                    <p className="truncate text-xs text-muted-foreground">{user.email}</p>
                                </div>
                                <StatusBadge tone={user.status === "ACTIVE" ? "success" : "neutral"} label={plainStatus(user.status)} />
                            </div>
                            <p className="text-xs text-muted-foreground">{[user.role?.name, user.team?.name || "No team", user.lastLoginAt ? `Last sign-in ${formatWorkspaceDateTime(user.lastLoginAt)}` : "Never signed in"].filter(Boolean).join(" · ")}</p>
                            {accessBadges(accessStates[user.id], locks[user.id]).map((badge) => <p key={badge.label} className="text-xs text-muted-foreground">{badge.label}</p>)}
                        </div>
                    )}
                    emptyState={{
                        icon: <Users className="size-10 text-muted-foreground opacity-50" />,
                        title: "No users found",
                        description: "Get started by inviting your first team member.",
                        action: (
                            <IconButton variant="outline" onClick={() => setDialogOpen(true)}>
                                <UserPlus className="size-4" />
                                Invite user
                            </IconButton>
                        ),
                    }}
                />
            </div>

            <BulkActionsToolbar
                selectedCount={isAllSelected ? totalItems : selectedRows.length}
                onClearSelection={clearSelection}
                module="users"
                disabled={deactivating}
                activateDeactivateLabel={deactivating ? "Deactivating…" : "Deactivate"}
                onActivateDeactivate={() => handleDeactivate(selectedRows)}
                onAssignManager={() => setAssignManagerDialogOpen(true)}
            />

            <InviteUserDialog
                open={dialogOpen}
                onOpenChange={setDialogOpen}
                onSuccess={() => {
                    setDialogOpen(false);
                    fetchUsers();
                    fetchAccessStates();
                }}
            />

            {userToEdit && (
                <EditUserDialog
                    user={userToEdit}
                    open={editDialogOpen}
                    onOpenChange={setEditDialogOpen}
                    onSuccess={() => {
                        setEditDialogOpen(false);
                        fetchUsers();
                    }}
                />
            )}

            {handOver && <HandOverDialog person={handOver} onClose={() => setHandOver(null)} onDone={() => setHandOver(null)} />}

            <BulkAssignManagerDialog
                open={assignManagerDialogOpen}
                onOpenChange={setAssignManagerDialogOpen}
                userIds={selectedRows}
                isAllSelected={isAllSelected}
                totalCount={totalItems}
                onSuccess={() => {
                    fetchUsers();
                    clearSelection();
                }}
                onPartial={() => fetchUsers()}
            />

            <StandardDialog
                open={!!sessionsFor}
                onClose={() => setSessionsFor(null)}
                title={`Active sessions: ${sessionsFor?.name ?? ""}`}
                maxWidth="sm"
                actions={<Button variant="outline" onClick={() => setSessionsFor(null)}>Close</Button>}
            >
                <div className="divide-y">
                    {loadingSessions ? (
                        <p className="text-sm text-muted-foreground">Loading…</p>
                    ) : sessionsError ? (
                        <div role="alert" className="text-sm">Unable to load sessions. <Button variant="outline" size="sm" onClick={() => sessionsFor && viewSessions(sessionsFor)}>Retry</Button></div>
                    ) : sessions.length === 0 ? (
                        <p className="text-sm text-muted-foreground">No active sessions.</p>
                    ) : (
                        sessions.map((session) => (
                            <div key={session.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                                <div className="min-w-0 flex-1 basis-48 break-words">
                                    <p className="text-sm font-medium">{session.userAgent || "Unknown device"}</p>
                                    <p className="text-xs text-muted-foreground">
                                        {session.ipAddress || "Unknown network"} · last active {formatWorkspaceRelativeTime(session.lastActiveAt)}
                                    </p>
                                </div>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={revokingSessionId === session.id}
                                    onClick={() => revokeUserSession(session.id)}
                                >
                                    Revoke
                                </Button>
                            </div>
                        ))
                    )}
                </div>
            </StandardDialog>

            <StandardDialog
                open={!!resetLink}
                onClose={() => setResetLink(null)}
                title={`Password reset link: ${resetLink?.userName ?? ""}`}
                maxWidth="sm"
                actions={<Button variant="outline" onClick={() => setResetLink(null)}>Close</Button>}
            >
                {resetLink && (
                    <div className="space-y-3 py-2">
                        <p className="text-sm text-muted-foreground">
                            Share this link with the user directly (Slack, in person, etc.); this app doesn&apos;t send
                            reset emails. It expires {formatWorkspaceDateTime(resetLink.expiresAt)} and can only be used once.
                        </p>
                        <div className="flex gap-2">
                            <Input aria-label="Password reset link" readOnly value={resetLink.url} className="font-mono text-xs" onFocus={(event) => event.target.select()} />
                            <Button
                                variant="outline"
                                size="icon"
                                aria-label="Copy password reset link"
                                onClick={() => navigator.clipboard.writeText(resetLink.url).then(() => toast.success("Link copied"))}
                            >
                                <Copy className="size-4" />
                            </Button>
                        </div>
                    </div>
                )}
            </StandardDialog>
        </div>
    );
}
