"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ColumnDef } from "@tanstack/react-table";
import { UserSearch } from "lucide-react";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { StatusBadge } from "@/components/common/status-badge";
import { PageHeader } from "@/components/layout/page-header";
import { DataTable } from "@/components/ui/data-table";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { PEOPLE_MIN_LETTERS, signInState, type PersonFound } from "@/lib/platform-people";

type Found = { people: PersonFound[]; more: boolean };

const lastSignIn = (person: PersonFound) => person.lastSignInAt ? formatWorkspaceDateTime(person.lastSignInAt) : "No sign-in on record";

function Workspace({ person }: { person: PersonFound }) {
    if (!person.workspace) return <span className="text-muted-foreground">None (platform)</span>;
    return <Link href={`/platform-admin/tenants/${person.workspace.id}`} className="block truncate hover:underline" title={person.workspace.name}>{person.workspace.name}</Link>;
}

// Super Admin › People: "I can't sign in, which workspace am I in?" answered without entering a workspace.
export default function PeoplePage() {
    const [search, setSearch] = useState("");
    const term = useDebouncedValue(search.trim(), 300);
    const [answer, setAnswer] = useState<{ term: string; found?: Found; failed?: boolean } | null>(null);
    const [again, setAgain] = useState(0);
    const ready = term.length >= PEOPLE_MIN_LETTERS;

    useEffect(() => {
        if (!ready) return;
        let current = true;
        apiFetch<Found>(`/platform-admin/people?search=${encodeURIComponent(term)}`)
            .then((found) => { if (current) setAnswer({ term, found }); })
            .catch(() => { if (current) setAnswer({ term, failed: true }); });
        return () => { current = false; };
    }, [term, ready, again]);

    const shown = ready && answer?.term === term ? answer : null;
    const columns = useMemo<ColumnDef<PersonFound, any>[]>(() => [
        {
            accessorKey: "name", header: "Person", size: 260,
            cell: ({ row }) => (
                <div className="min-w-0">
                    <span className="block truncate font-medium" title={row.original.name}>{row.original.name}</span>
                    <span className="block truncate text-xs text-muted-foreground" title={row.original.email}>{row.original.email}</span>
                </div>
            ),
        },
        { id: "workspace", accessorFn: (row) => row.workspace?.name ?? "", header: "Workspace", size: 200, cell: ({ row }) => <Workspace person={row.original} /> },
        { accessorKey: "role", header: "Role", size: 150, cell: ({ row }) => <span className="block truncate text-muted-foreground">{row.original.role ?? "None"}</span> },
        {
            id: "signIn", accessorFn: (row) => signInState(row).label, header: "Sign-in", size: 300,
            cell: ({ row }) => { const state = signInState(row.original); return <div className="min-w-0"><StatusBadge tone={state.tone} label={state.label} />{state.help && <span className="block truncate text-xs text-muted-foreground" title={state.help}>{state.help}</span>}</div>; },
        },
        { id: "twoStep", accessorFn: (row) => row.twoStep ? "On" : "Off", header: "Two-factor", size: 100, cell: ({ row }) => <span className="text-muted-foreground">{row.original.twoStep ? "On" : "Off"}</span> },
        { accessorKey: "lastSignInAt", header: "Last sign-in", size: 170, cell: ({ row }) => <span className="text-muted-foreground">{lastSignIn(row.original)}</span> },
    ], []);

    return (
        <div className="min-w-0">
            <PageHeader title="People" description="Find somebody in any workspace, and see why they can't sign in." />
            <div className="mb-3"><ListToolbar search={{ value: search, onChange: setSearch, placeholder: "Name or email address", label: "Search people in all workspaces", inputId: "people-search" }} /></div>
            {!ready ? (
                <EmptyState icon={<UserSearch />} title="Who are you looking for?" description={`Type at least ${PEOPLE_MIN_LETTERS} letters of a name or an email address.`} />
            ) : shown?.failed ? (
                <ErrorState description="People couldn't be searched." onRetry={() => { setAnswer(null); setAgain((count) => count + 1); }} />
            ) : (
                <>
                    {shown?.found?.more && <p role="status" className="mb-2 text-sm text-muted-foreground">Only the first {shown.found.people.length} are shown. Type more of the name or address.</p>}
                    <DataTable
                        storageKey="platform-admin-people-table"
                        data={shown?.found?.people ?? []}
                        columns={columns}
                        loading={!shown}
                        getRowId={(row) => row.id}
                        clientSort
                        mobileCard={(person) => {
                            const state = signInState(person);
                            return (
                                <div className="space-y-1">
                                    <div className="flex items-center justify-between gap-2"><span className="truncate font-medium">{person.name}</span><StatusBadge tone={state.tone} label={state.label} /></div>
                                    <div className="truncate text-xs text-muted-foreground">{person.email}</div>
                                    <div className="text-xs"><Workspace person={person} /></div>
                                    {state.help && <div className="text-xs text-muted-foreground">{state.help}</div>}
                                    <div className="text-xs text-muted-foreground">Last sign-in: {lastSignIn(person)}</div>
                                </div>
                            );
                        }}
                        emptyState={{ title: "Nobody found", description: "Check the spelling, or try the email address.", kind: "no-match" }}
                    />
                </>
            )}
        </div>
    );
}
