"use client";

import { useEffect, useState } from "react";
import { Users } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { FormField } from "@/components/common/form-field";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { TableCell, TableRow } from "@/components/ui/table";
import { DeskDialog, DeskTable, RowActions, TabHeader, useDeskAction, useDeskDelete, useDeskList } from "./desk-shared";

type Queue = { id: string; name: string; isDefault: boolean; memberUserIds?: string[] };
type Person = { id: string; name: string | null; email: string };

const personName = (person: Person) => person.name || person.email;

// Queues: one line per queue with who is in it. The name and the members each have their own window.
export function QueuesTab() {
    const list = useDeskList<Queue>("/case-queues", "The case queues couldn't be loaded.");
    const [users, setUsers] = useState<Person[]>([]);
    const [editing, setEditing] = useState<Queue | "new" | null>(null);
    const [membersOf, setMembersOf] = useState<Queue | null>(null);
    const remove = useDeskDelete("/case-queues", "queue", list.load);
    const add = () => setEditing("new");

    useEffect(() => {
        apiFetch<Person[]>("/users").then((data) => setUsers(Array.isArray(data) ? data : [])).catch(() => undefined);
    }, []);

    const memberNames = (queue: Queue) => {
        const ids = queue.memberUserIds ?? [];
        if (ids.length === 0) return "Nobody yet";
        const names = ids.map((id) => users.find((user) => user.id === id)).filter((user): user is Person => !!user).map(personName);
        if (names.length === 0) return `${ids.length} ${ids.length === 1 ? "person" : "people"}`;
        return names.length > 4 ? `${names.slice(0, 4).join(", ")} and ${names.length - 4} more` : names.join(", ");
    };

    return (
        <>
            <TabHeader note="Groups of people who take cases. A new case goes to the members of its queue in turn." addLabel="Add queue" onAdd={add} />
            <DeskTable list={list} columns={["Queue", "Members"]} empty="No case queues yet" addLabel="Add queue" onAdd={add} exportName="Case queues">
                {list.rows.map((queue) => (
                    <TableRow key={queue.id}>
                        <TableCell className="font-medium">{queue.name}{queue.isDefault ? <Badge className="ml-2">Default</Badge> : null}</TableCell>
                        <TableCell className="max-w-0 w-full truncate text-muted-foreground" title={memberNames(queue)}>{memberNames(queue)}</TableCell>
                        <TableCell>
                            <RowActions name={queue.name} onEdit={() => setEditing(queue)} onDelete={() => remove(queue, queue.name)}>
                                <Button variant="outline" size="sm" onClick={() => setMembersOf(queue)} aria-label={`Members of ${queue.name}`}><Users className="size-3.5" />Members</Button>
                            </RowActions>
                        </TableCell>
                    </TableRow>
                ))}
            </DeskTable>
            {editing ? <QueueDialog queue={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={list.load} /> : null}
            {membersOf ? <MembersDialog queue={membersOf} users={users} onClose={() => setMembersOf(null)} onSaved={list.load} /> : null}
        </>
    );
}

function QueueDialog({ queue, onClose, onSaved }: { queue: Queue | null; onClose: () => void; onSaved: () => unknown }) {
    const [name, setName] = useState(queue?.name ?? "");
    const [error, setError] = useState<string | null>(null);
    const { busy, run } = useDeskAction(onSaved);
    const save = async () => {
        if (!name.trim()) return setError("Enter a name.");
        const body = JSON.stringify({ name: name.trim() });
        const ok = await run(
            () => (queue ? apiFetch(`/case-queues/${queue.id}`, { method: "PATCH", body }) : apiFetch("/case-queues", { method: "POST", body })),
            queue ? "Queue saved" : "Queue added. Choose its members next.",
            "The queue couldn't be saved",
        );
        if (ok) onClose();
    };
    return (
        <DeskDialog title={queue ? "Rename queue" : "Add queue"} saving={busy} dirty={name !== (queue?.name ?? "")} onClose={onClose} onSave={save}>
            <FormField id="case-queue-name" label="Name" required error={error}>
                <Input autoFocus value={name} placeholder="e.g. Admissions support" onChange={(event) => { setName(event.target.value); setError(null); }} />
            </FormField>
        </DeskDialog>
    );
}

function MembersDialog({ queue, users, onClose, onSaved }: { queue: Queue; users: Person[]; onClose: () => void; onSaved: () => unknown }) {
    const [chosen, setChosen] = useState<string[]>(queue.memberUserIds ?? []);
    const [find, setFind] = useState("");
    const { busy, run } = useDeskAction(onSaved);
    const shown = users.filter((user) => `${user.name ?? ""} ${user.email}`.toLowerCase().includes(find.trim().toLowerCase()));
    // The same people in another order is not a change.
    const before = queue.memberUserIds ?? [];
    const changed = chosen.length !== before.length || chosen.some((id) => !before.includes(id));
    const save = async () => {
        const ok = await run(
            () => apiFetch(`/case-queues/${queue.id}/members`, { method: "PUT", body: JSON.stringify({ userIds: chosen }) }),
            "Queue members saved",
            "The queue members couldn't be saved",
        );
        if (ok) onClose();
    };
    return (
        <DeskDialog title={`Members of ${queue.name}`} subtitle="New cases in this queue go to these people in turn." saving={busy} dirty={changed} onClose={onClose} onSave={save}>
            {users.length > 8 ? <Input aria-label="Find a person" placeholder="Find a person" value={find} onChange={(event) => setFind(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} /> : null}
            <div role="group" aria-label={`Members of ${queue.name}`} className="max-h-72 space-y-0.5 overflow-y-auto">
                {shown.length === 0 ? <p className="py-2 text-sm text-muted-foreground">Nobody matches.</p> : shown.map((user) => (
                    <label key={user.id} className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1 text-sm hover:bg-muted">
                        <Checkbox checked={chosen.includes(user.id)} onCheckedChange={(checked) => setChosen((current) => (checked ? [...current.filter((id) => id !== user.id), user.id] : current.filter((id) => id !== user.id)))} />
                        <span className="min-w-0 truncate">{personName(user)}</span>
                    </label>
                ))}
            </div>
            <p className="text-xs text-muted-foreground">{chosen.length} chosen</p>
        </DeskDialog>
    );
}
