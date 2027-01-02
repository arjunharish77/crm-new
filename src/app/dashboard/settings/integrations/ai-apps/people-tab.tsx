"use client";

import { useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import type { ColumnDef } from "@tanstack/react-table";
import { ListFilter, Users } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ListToolbar, type FilterChip } from "@/components/common/list-toolbar";
import { SelectionBar } from "@/components/common/selection-bar";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { MCP_ACCESS_OPTIONS, type McpAccessWord } from "@/lib/mcp/words";
import { PersonText, useActivityFetch } from "../../security/activity-shared";
import { AI_APPS_PATH, useReloadWhenShown, type TabProps } from "./shared";

type Person = { userId: string; name: string | null; email: string; teamId: string | null; teamName: string | null; roleId: string | null; roleName: string | null; level: McpAccessWord; openConnections: number };

const MOST_AT_ONCE = 500;
const ACCESS_FILTERS = [{ value: "", label: "Everyone" }, ...MCP_ACCESS_OPTIONS];
const nameOf = (person: Person) => person.name || person.email;
const peopleWords = (count: number) => `${count.toLocaleString("en-IN")} ${count === 1 ? "person" : "people"}`;

/** The teams or roles that occur in the list, by name. */
function choices(people: Person[], id: "teamId" | "roleId", name: "teamName" | "roleName") {
    const found = new Map(people.flatMap((person) => (person[id] && person[name] ? [[person[id], person[name]] as const] : [])));
    return [...found].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
}

// Decision 3: Off, Read only, or Read and change, for one person or many.
export function PeopleTab({ overview, shown }: TabProps) {
    const confirm = useConfirm();
    const list = useActivityFetch<{ people: Person[] }>("/settings/ai-apps/people");
    useReloadWhenShown(shown, list.retry);
    const [search, setSearch] = useUrlState<string>("q", "");
    const [team, setTeam] = useUrlState<string>("team", "");
    const [role, setRole] = useUrlState<string>("role", "");
    const [access, setAccess] = useUrlState<string>("access", "");
    const [selected, setSelected] = useState<string[]>([]);
    const [busy, setBusy] = useState(false);

    const people = useMemo(() => list.data?.people ?? [], [list.data]);
    const teams = useMemo(() => choices(people, "teamId", "teamName"), [people]);
    const roles = useMemo(() => choices(people, "roleId", "roleName"), [people]);
    const rows = useMemo(() => {
        const needle = search.trim().toLowerCase();
        return people.filter((person) => (!needle || `${person.name ?? ""} ${person.email}`.toLowerCase().includes(needle))
            && (!team || person.teamId === team) && (!role || person.roleId === role) && (!access || person.level === access));
    }, [people, search, team, role, access]);
    const accepted = !!overview.settings.noticeAcceptedAt;

    const setLevel = async (ids: string[], level: McpAccessWord) => {
        const chosen = people.filter((person) => ids.includes(person.userId));
        const open = chosen.reduce((sum, person) => sum + person.openConnections, 0);
        if (level === "OFF" && open) {
            const who = chosen.length === 1 ? nameOf(chosen[0]) : peopleWords(chosen.length);
            const ok = await confirm({ title: `Turn off AI apps for ${who}?`, description: `${open === 1 ? "Their open connection is" : `Their ${open} open connections are`} closed at once. They have to connect again if you turn it back on.`, confirmLabel: "Turn off", destructive: true });
            if (!ok) return;
        }
        setBusy(true);
        try {
            const result = await apiFetch<{ changed: number; skipped: number }>("/settings/ai-apps/people", { method: "PUT", body: JSON.stringify({ userIds: ids, level }) });
            const skipped = result.skipped ? ` ${peopleWords(result.skipped)} can't use AI apps, so nothing changed for them.` : "";
            toast.success(`${result.changed ? `Changed for ${peopleWords(result.changed)}.` : "Nothing to change."}${skipped}`);
            setSelected([]);
        } catch (error) {
            toast.error((error as Error)?.message || "The access couldn't be changed");
        } finally {
            setBusy(false);
            list.retry();
        }
    };

    // Someone hidden by a filter must not stay ticked.
    const filter = (apply: () => void) => { apply(); setSelected([]); };
    const clear = () => filter(() => { setTeam(""); setRole(""); });
    const chips: FilterChip[] = [
        ...(team ? [{ id: "team", label: `Team: ${teams.find((option) => option.value === team)?.label ?? "not found"}`, onRemove: () => filter(() => setTeam("")) }] : []),
        ...(role ? [{ id: "role", label: `Role: ${roles.find((option) => option.value === role)?.label ?? "not found"}`, onRemove: () => filter(() => setRole("")) }] : []),
    ];
    const picker = (person: Person) => (
        <OptionSelect size="sm" className="w-40" aria-label={`Access of ${nameOf(person)}`} disabled={busy || (!accepted && person.level === "OFF")} value={person.level} options={MCP_ACCESS_OPTIONS} onValueChange={(next) => void setLevel([person.userId], next as McpAccessWord)} />
    );
    const columns: ColumnDef<Person, any>[] = [
        { id: "person", accessorFn: nameOf, header: "Person", size: 300, enableSorting: true, cell: ({ row }) => <PersonText name={nameOf(row.original)} email={row.original.email} /> },
        { id: "level", header: "Access", size: 180, cell: ({ row }) => picker(row.original) },
        { id: "connections", accessorKey: "openConnections", header: "Open connections", size: 150, enableSorting: true, cell: ({ row }) => <span className="tabular-nums">{row.original.openConnections || "—"}</span> },
        { id: "team", accessorFn: (person) => person.teamName ?? "", header: "Team", size: 180, enableSorting: true, cell: ({ row }) => <span className="block truncate" title={row.original.teamName ?? undefined}>{row.original.teamName ?? "—"}</span> },
        { id: "role", accessorFn: (person) => person.roleName ?? "", header: "Role", size: 180, enableSorting: true, cell: ({ row }) => <span className="block truncate" title={row.original.roleName ?? undefined}>{row.original.roleName ?? "—"}</span> },
    ];

    return (
        <div className="space-y-3">
            {overview.settings.changesEnabled ? null : (
                <p className="text-sm text-muted-foreground">Changes are off for this workspace, so “Read and change” works as Read only until you turn them on in <HoverLink className="text-primary hover:underline" href={`${AI_APPS_PATH}?section=settings`}>Settings</HoverLink>.</p>
            )}
            <DataTable
                columns={columns}
                data={rows}
                getRowId={(person) => person.userId}
                loading={list.loading && !list.data}
                error={list.failed ? "We couldn't load the people." : null}
                onRetry={list.retry}
                clientSort
                fixedLayout
                storageKey="ai-apps-people"
                enableRowSelection={accepted}
                rowSelectionIds={selected}
                onRowSelectionIdsChange={setSelected}
                toolbarActions={
                    <ListToolbar
                        search={{ value: search, onChange: (value) => filter(() => setSearch(value)), placeholder: "Search people", label: "Search people" }}
                        quickFilters={ACCESS_FILTERS}
                        quickFilter={access}
                        onQuickFilterChange={(value) => filter(() => setAccess(value))}
                        chips={chips}
                        onClearAll={clear}
                        actions={
                            <Popover>
                                <PopoverTrigger asChild><Button variant="outline" size="sm"><ListFilter className="size-4" />Filters{chips.length ? <span className="rounded-full bg-muted px-1.5 text-xs tabular-nums">{chips.length}</span> : null}</Button></PopoverTrigger>
                                <PopoverContent align="end" className="w-[min(30rem,calc(100vw-2rem))] p-3">
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                        <div className="space-y-1"><Label htmlFor="ai-people-team">Team</Label><OptionSelect id="ai-people-team" emptyLabel="Any team" value={team} options={teams} onValueChange={(value) => filter(() => setTeam(value))} /></div>
                                        <div className="space-y-1"><Label htmlFor="ai-people-role">Role</Label><OptionSelect id="ai-people-role" emptyLabel="Any role" value={role} options={roles} onValueChange={(value) => filter(() => setRole(value))} /></div>
                                    </div>
                                </PopoverContent>
                            </Popover>
                        }
                    />
                }
                mobileCard={(person) => (
                    <span className="block space-y-1.5 text-sm">
                        <PersonText name={nameOf(person)} email={person.email} />
                        <span className="block text-xs text-muted-foreground">{[person.teamName, person.roleName, person.openConnections ? `${person.openConnections} open` : ""].filter(Boolean).join(" · ")}</span>
                        {picker(person)}
                    </span>
                )}
                emptyState={search || team || role || access ? {
                    title: "Nobody matches", description: "Try another name, team or role.", kind: "no-match",
                    action: <Button variant="outline" onClick={() => filter(() => { setSearch(""); setAccess(""); clear(); })}>Clear filters</Button>,
                } : { title: "No people yet", description: "People you add under Users & access show here.", icon: <Users /> }}
            />
            <SelectionBar
                count={selected.length}
                onClear={() => setSelected([])}
                actions={MCP_ACCESS_OPTIONS.map((option) => ({ label: option.label, disabled: busy || selected.length > MOST_AT_ONCE, destructive: option.value === "OFF", onClick: () => void setLevel(selected, option.value) }))}
            />
            {selected.length > MOST_AT_ONCE ? <p role="alert" className="text-sm text-destructive">Choose at most {MOST_AT_ONCE} people at a time.</p> : null}
        </div>
    );
}
