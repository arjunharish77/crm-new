"use client";

import { PageHeader } from "@/components/layout/page-header";

import { useEffect, useState, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ColumnDef } from "@tanstack/react-table";
import { Plus, Pencil, Trash2, Users } from "lucide-react";
import { DataTable } from "@/components/ui/data-table";
import { Button as UiButton } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { toast } from "sonner";
import { Team } from "@/types/user";
import { apiFetch } from "@/lib/api";

import { CreateTeamDialog } from "./create-team-dialog";
import { useConfirmDelete } from "@/components/common/used-by-note";
import { ErrorState } from "@/components/common/error-state";
import { countOf } from "@/lib/display/labels";
import { HoverLink } from "@/components/common/hover-link";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";

export default function TeamsPage() {
    const confirmDelete = useConfirmDelete();
    const router = useRouter();
    const [teams, setTeams] = useState<Team[]>([]);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [createDialogOpen, setCreateDialogOpen] = useState(false);
    const [selectedTeam, setSelectedTeam] = useState<Team | null>(null);

    const fetchTeams = useCallback(async () => {
        setLoading(true);
        setLoadError(null);
        try {
            const data = await apiFetch("/teams");
            setTeams(
                (Array.isArray(data) ? data : []).map((team: any) => ({
                    id: team.id,
                    name: team.name,
                    description: team.description,
                    leadId: team.leadId,
                    memberCount: team._count?.members ?? team.memberCount ?? team.members?.length ?? 0,
                    createdAt: team.createdAt,
                    workingHours: team.workingHours,
                    timezone: team.timezone,
                    defaultRoleId: team.defaultRoleId,
                    defaultSalesGroupId: team.defaultSalesGroupId,
                }))
            );
        } catch (error: any) {
            setLoadError(error?.message || "Teams couldn't be loaded.");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchTeams();
    }, [fetchTeams]);

    const handleCreateSuccess = () => {
        setCreateDialogOpen(false);
        setSelectedTeam(null);
        fetchTeams();
    };

    const handleEdit = (team: Team) => {
        setSelectedTeam(team);
        setCreateDialogOpen(true);
    };

    const handleDelete = async (team: Team) => {
        if (!(await confirmDelete("team", team.id, { title: `Delete ${team.name}?`, description: "The people in it stay in the CRM.", confirmLabel: "Delete team" }, "All of these go on without this team."))) return;

        try {
            await apiFetch(`/teams/${team.id}`, { method: "DELETE" });
            toast.success("Team deleted");
            fetchTeams();
        } catch (error: any) {
            toast.error(error.message || "Failed to delete team");
        }
    };

    const columns = useMemo<ColumnDef<Team, any>[]>(() => [
        {
            accessorKey: 'name',
            header: 'Team name',
            size: 260,
            cell: ({ row }) => (
                <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{row.original.name}</div>
                    {row.original.description ? <div className="truncate text-xs text-muted-foreground" title={row.original.description}>{row.original.description}</div> : null}
                </div>
            ),
        },
        {
            accessorKey: 'memberCount',
            header: 'Members',
            size: 140,
            cell: ({ row }) => <span className="text-sm text-muted-foreground">{countOf(row.original.memberCount ?? 0, "member")}</span>,
        },
        {
            id: 'actions',
            header: '',
            size: 150,
            cell: ({ row }) => (
                <div className="flex gap-1">
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <UiButton
                                variant="ghost"
                                size="icon-sm"
                                aria-label={`Manage members of ${row.original.name}`}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    router.push(`/dashboard/settings/access/teams/${row.original.id}`);
                                }}
                            >
                                <Users className="size-4" />
                            </UiButton>
                        </TooltipTrigger>
                        <TooltipContent>Manage members</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <UiButton
                                variant="ghost"
                                size="icon-sm"
                                aria-label={`Edit ${row.original.name}`}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    handleEdit(row.original);
                                }}
                            >
                                <Pencil className="size-4" />
                            </UiButton>
                        </TooltipTrigger>
                        <TooltipContent>Edit</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <UiButton
                                variant="ghost"
                                size="icon-sm"
                                aria-label={`Delete ${row.original.name}`}
                                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                                onClick={(event) => {
                                    event.stopPropagation();
                                    handleDelete(row.original);
                                }}
                            >
                                <Trash2 className="size-4" />
                            </UiButton>
                        </TooltipTrigger>
                        <TooltipContent>Delete</TooltipContent>
                    </Tooltip>
                </div>
            ),
        },
    ], [router]);

    return (
        <div className="min-w-0">
            <PageHeader title="Teams" description="Who works together, for assignment and reports. Open a team to see its members." primaryAction={
                <Button
                    onClick={() => {
                        setSelectedTeam(null);
                        setCreateDialogOpen(true);
                    }}
                >
                    <Plus className="size-4" />
                    Create team
                </Button>
            } />

            {loadError ? (
                <ErrorState title="Teams couldn't be loaded" description={loadError} onRetry={fetchTeams} />
            ) : (
            <Card className="min-w-0 w-full gap-0 overflow-hidden py-0">
                    {/* On a phone each team is a card with its own menu; the table shows from tablet size up. */}
                    {teams.length > 0 ? (
                        <ul className="divide-y md:hidden">
                            {teams.map((team) => (
                                <li key={team.id} className="flex min-w-0 items-center gap-2 px-3 py-2">
                                    <HoverLink href={`/dashboard/settings/access/teams/${team.id}`} className="min-w-0 flex-1 rounded-sm py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                        <span className="block truncate text-sm font-medium">{team.name}</span>
                                        <span className="block truncate text-xs text-muted-foreground">{[countOf(team.memberCount ?? 0, "member"), team.description].filter(Boolean).join(" · ")}</span>
                                    </HoverLink>
                                    <RowActionsMenu label={`Actions for ${team.name}`} actions={[
                                        { key: "edit", label: "Edit", onSelect: () => handleEdit(team) },
                                        { key: "delete", label: "Delete", destructive: true, onSelect: () => handleDelete(team) },
                                    ]} />
                                </li>
                            ))}
                        </ul>
                    ) : null}
                    <DataTable exportName="Teams"
                        className={teams.length > 0 ? "hidden md:block" : undefined}
                        storageKey="settings-teams-table"
                        data={teams}
                        columns={columns}
                        loading={loading}
                        getRowId={(row) => row.id}
                        onRowClick={(row) => router.push(`/dashboard/settings/access/teams/${row.id}`)}
                        emptyState={{
                            icon: <Users className="size-10 text-muted-foreground opacity-50" />,
                            title: "No teams yet",
                            description: "A team groups people for assignment and reports.",
                            action: (
                                <Button variant="outline" onClick={() => setCreateDialogOpen(true)}>
                                    <Plus className="size-4" />
                                    Create team
                                </Button>
                            ),
                        }}
                    />
            </Card>
            )}

            <CreateTeamDialog
                open={createDialogOpen}
                onOpenChange={setCreateDialogOpen}
                team={selectedTeam}
                onSuccess={handleCreateSuccess}
            />
        </div>
    );
}
