"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { ColumnDef } from "@tanstack/react-table";
import { LockOpen, MoreHorizontal, Send, ShieldOff, UserSearch } from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { StatusBadge } from "@/components/common/status-badge";
import { useReasonDialog } from "@/components/common/reason-dialog";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { PEOPLE_MIN_LETTERS, peopleActions, signInState, type PersonFound } from "@/lib/platform-people";

type Found = { people: PersonFound[]; more: boolean };

const lastSignIn = (person: PersonFound) => person.lastSignInAt ? formatWorkspaceDateTime(person.lastSignInAt) : "No sign-in on record";

function Workspace({ person }: { person: PersonFound }) {
    if (!person.workspace) return <span className="text-muted-foreground">None (platform)</span>;
    return <HoverLink href={`/platform-admin/tenants/${person.workspace.id}`} className="block truncate hover:underline" title={person.workspace.name}>{person.workspace.name}</HoverLink>;
}

type PeopleAction = "RESEND_INVITATION" | "RESET_TWO_FACTOR" | "UNLOCK";

/** The words of the window that asks for a reason. */
const ASK: Record<PeopleAction, (person: PersonFound, who: string) => { title: string; description: string; confirmLabel: string }> = {
    RESEND_INVITATION: (person, who) => ({ title: `Send ${who}'s invitation again?`, description: `${person.email} gets a new link that works for 72 hours. The earlier link stops working.`, confirmLabel: "Send invitation" }),
    RESET_TWO_FACTOR: (_person, who) => ({ title: `Reset two-factor sign-in for ${who}?`, description: "Check first that it's really them asking. They're signed out everywhere, told by email, and can sign in with only their password until they set two-factor up again.", confirmLabel: "Reset two-factor" }),
    UNLOCK: (_person, who) => ({ title: `Unlock ${who}?`, description: "They can try to sign in again straight away, at every place. They still need their own password and code.", confirmLabel: "Unlock" }),
};

function PersonMenu({ person, busy, onAction }: { person: PersonFound; busy: boolean; onAction: (person: PersonFound, action: PeopleAction) => void }) {
    const can = peopleActions(person);
    if (!can.resendInvitation && !can.resetTwoFactor && !can.unlock) return null;
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={`Actions for ${person.name || person.email}`}><MoreHorizontal className="size-4" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
                {can.unlock && <DropdownMenuItem onSelect={() => onAction(person, "UNLOCK")}><LockOpen className="size-4" />Unlock</DropdownMenuItem>}
                {can.resendInvitation && <DropdownMenuItem onSelect={() => onAction(person, "RESEND_INVITATION")}><Send className="size-4" />Send invitation again</DropdownMenuItem>}
                {can.resetTwoFactor && <DropdownMenuItem onSelect={() => onAction(person, "RESET_TWO_FACTOR")}><ShieldOff className="size-4" />Reset two-factor sign-in</DropdownMenuItem>}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

// Super Admin › People: "I can't sign in, which workspace am I in?" answered without entering a workspace.
export default function PeoplePage() {
    const [search, setSearch] = useState("");
    const term = useDebouncedValue(search.trim(), 300);
    const [answer, setAnswer] = useState<{ term: string; found?: Found; failed?: boolean } | null>(null);
    const [again, setAgain] = useState(0);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [reasonDialog, askReason] = useReasonDialog();
    const ready = term.length >= PEOPLE_MIN_LETTERS;

    useEffect(() => {
        if (!ready) return;
        let current = true;
        apiFetch<Found>(`/platform-admin/people?search=${encodeURIComponent(term)}`)
            .then((found) => { if (current) setAnswer({ term, found }); })
            .catch(() => { if (current) setAnswer({ term, failed: true }); });
        return () => { current = false; };
    }, [term, ready, again]);

    const act = useCallback(async (person: PersonFound, action: PeopleAction) => {
        const who = person.name || person.email;
        const invite = action === "RESEND_INVITATION";
        const reason = await askReason({
            ...ASK[action](person, who),
            label: person.workspace ? "Reason (the workspace's admins can see it in their audit log)" : "Reason (kept in the audit log)",
            required: true,
            destructive: action === "RESET_TWO_FACTOR",
            validate: (value) => (value.length < 5 ? "At least 5 letters." : value.length > 500 ? "At most 500 letters." : null),
        });
        if (reason === null) return;
        setBusyId(person.id);
        try {
            const answer = await apiFetch<{ delivery?: string | null }>(`/platform-admin/people/${person.id}`, { method: "POST", body: JSON.stringify({ action, reason }) });
            if (action === "UNLOCK") toast.success(`${who} can try to sign in again`);
            else if (!invite) toast.success(`${who} can sign in with their password and set two-factor up again`);
            else if (answer.delivery === "FAILED") toast.error("The new link was made, but the email couldn't be sent. Try again in a few minutes.");
            else if (answer.delivery === "NOT_SENT") toast.warning("The new link was made, but invitation emails are switched off on this server.");
            else toast.success(`Invitation sent to ${person.email}`);
        } catch (error) {
            toast.error((error as { message?: string })?.message || "That didn't work. Try again.");
        } finally {
            setBusyId(null);
            setAgain((count) => count + 1);
        }
    }, [askReason]);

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
            cell: ({ row }) => { const state = signInState(row.original); return <div className="min-w-0"><StatusBadge tone={state.tone} label={state.label} />{state.help && <span className="block max-w-72 whitespace-normal text-xs text-muted-foreground" title={state.help}>{state.help}</span>}</div>; },
        },
        { id: "twoStep", accessorFn: (row) => row.twoStep ? "On" : "Off", header: "Two-factor", size: 100, cell: ({ row }) => <span className="text-muted-foreground">{row.original.twoStep ? "On" : "Off"}</span> },
        { accessorKey: "lastSignInAt", header: "Last sign-in", size: 170, cell: ({ row }) => <span className="text-muted-foreground">{lastSignIn(row.original)}</span> },
    ], []);

    return (
        <div className="min-w-0">
            {reasonDialog}
            <PageHeader title="People" description="Find somebody in any workspace, see why they can't sign in, and help them back in." />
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
                        rowActions={(person) => <PersonMenu person={person} busy={busyId === person.id} onAction={act} />}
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
