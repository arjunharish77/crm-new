"use client";

import { useState } from "react";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { TableCell, TableRow } from "@/components/ui/table";
import { channelLabel, plainStatus } from "@/lib/display/labels";
import { useAuth } from "@/providers/auth-provider";
import { DeskDialog, DeskTable, RowActions, TabHeader, useDeskAction, useDeskDelete, useDeskList } from "./desk-shared";

// The four simple lists of the service desk: case types, statuses, priorities and inbound addresses.

type CaseType = { id: string; name: string; description: string | null };

export function TypesTab() {
    const list = useDeskList<CaseType>("/case-types", "The case types couldn't be loaded.");
    const [editing, setEditing] = useState<CaseType | "new" | null>(null);
    const remove = useDeskDelete("/case-types", "case type", list.load);
    const add = () => setEditing("new");
    return (
        <>
            <TabHeader note="What a case is about, such as a fee query or a document problem." addLabel="Add type" onAdd={add} />
            <DeskTable list={list} columns={["Type", "Description"]} empty="No case types yet" addLabel="Add type" onAdd={add} exportName="Case types">
                {list.rows.map((type) => (
                    <TableRow key={type.id}>
                        <TableCell className="font-medium">{type.name}</TableCell>
                        <TableCell className="max-w-0 w-full truncate text-muted-foreground">{type.description || "—"}</TableCell>
                        <TableCell><RowActions name={type.name} onEdit={() => setEditing(type)} onDelete={() => remove(type, type.name)} /></TableCell>
                    </TableRow>
                ))}
            </DeskTable>
            {editing ? <TypeDialog type={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={list.load} /> : null}
        </>
    );
}

function TypeDialog({ type, onClose, onSaved }: { type: CaseType | null; onClose: () => void; onSaved: () => unknown }) {
    const [name, setName] = useState(type?.name ?? "");
    const [description, setDescription] = useState(type?.description ?? "");
    const [error, setError] = useState<string | null>(null);
    const { busy, run } = useDeskAction(onSaved);
    const save = async () => {
        if (!name.trim()) return setError("Enter a name.");
        const body = JSON.stringify({ name: name.trim(), description: description.trim() || null });
        const ok = await run(
            () => (type ? apiFetch(`/case-types/${type.id}`, { method: "PATCH", body }) : apiFetch("/case-types", { method: "POST", body })),
            type ? "Case type saved" : "Case type added",
            "The case type couldn't be saved",
        );
        if (ok) onClose();
    };
    return (
        <DeskDialog title={type ? "Edit case type" : "Add case type"} saving={busy} dirty={name !== (type?.name ?? "") || description !== (type?.description ?? "")} onClose={onClose} onSave={save}>
            <FormField id="case-type-name" label="Name" required error={error}>
                <Input autoFocus value={name} placeholder="e.g. Fee query" onChange={(event) => { setName(event.target.value); setError(null); }} />
            </FormField>
            <FormField id="case-type-description" label="Description">
                <Input value={description} placeholder="Optional" onChange={(event) => setDescription(event.target.value)} />
            </FormField>
        </DeskDialog>
    );
}

const STATUS_CATEGORIES = ["OPEN", "PENDING", "RESOLVED", "CLOSED"];
const closesCase = (category: string) => category === "RESOLVED" || category === "CLOSED";

type CaseStatus = { id: string; name: string; category: string; isDefault: boolean; isClosedStatus: boolean };

export function StatusesTab() {
    const list = useDeskList<CaseStatus>("/case-statuses", "The case statuses couldn't be loaded.");
    const [editing, setEditing] = useState<CaseStatus | "new" | null>(null);
    const remove = useDeskDelete("/case-statuses", "status", list.load);
    const { busy, run } = useDeskAction(list.load);
    const add = () => setEditing("new");
    const makeDefault = (status: CaseStatus) => run(
        () => apiFetch(`/case-statuses/${status.id}`, { method: "PATCH", body: JSON.stringify({ isDefault: true }) }),
        `New cases now start as ${status.name}`,
        "The default status couldn't be changed",
    );
    return (
        <>
            <TabHeader note="The steps a case moves through. New cases start in the default status." addLabel="Add status" onAdd={add} />
            <DeskTable list={list} columns={["Status", "Stage", "Closes the case", "Default"]} empty="No case statuses yet" addLabel="Add status" onAdd={add} exportName="Case statuses">
                {list.rows.map((status) => (
                    <TableRow key={status.id}>
                        <TableCell className="font-medium">{status.name}</TableCell>
                        <TableCell>{plainStatus(status.category)}</TableCell>
                        <TableCell>{status.isClosedStatus ? "Yes" : "—"}</TableCell>
                        <TableCell>
                            {status.isDefault ? <Badge>Default</Badge> : <Button variant="ghost" size="xs" disabled={busy} onClick={() => makeDefault(status)}>Make default</Button>}
                        </TableCell>
                        <TableCell><RowActions name={status.name} onEdit={() => setEditing(status)} onDelete={() => remove(status, status.name)} /></TableCell>
                    </TableRow>
                ))}
            </DeskTable>
            {editing ? <StatusDialog status={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={list.load} /> : null}
        </>
    );
}

function StatusDialog({ status, onClose, onSaved }: { status: CaseStatus | null; onClose: () => void; onSaved: () => unknown }) {
    const [name, setName] = useState(status?.name ?? "");
    const [category, setCategory] = useState(status?.category ?? "OPEN");
    const [error, setError] = useState<string | null>(null);
    const { busy, run } = useDeskAction(onSaved);
    const save = async () => {
        if (!name.trim()) return setError("Enter a name.");
        // A status closes the case when its stage is Resolved or Closed, as it always has on adding one.
        const body = JSON.stringify(status
            ? { name: name.trim(), ...(category !== status.category ? { category, isClosedStatus: closesCase(category) } : {}) }
            : { name: name.trim(), category, isClosedStatus: closesCase(category) });
        const ok = await run(
            () => (status ? apiFetch(`/case-statuses/${status.id}`, { method: "PATCH", body }) : apiFetch("/case-statuses", { method: "POST", body })),
            status ? "Status saved" : "Status added",
            "The status couldn't be saved",
        );
        if (ok) onClose();
    };
    return (
        <DeskDialog title={status ? "Edit case status" : "Add case status"} saving={busy} dirty={name !== (status?.name ?? "") || category !== (status?.category ?? "OPEN")} onClose={onClose} onSave={save}>
            <FormField id="case-status-name" label="Name" required error={error}>
                <Input autoFocus value={name} placeholder="e.g. Waiting for documents" onChange={(event) => { setName(event.target.value); setError(null); }} />
            </FormField>
            <SelectField id="case-status-category" label="Stage" value={category} onValueChange={setCategory} help="Resolved and Closed close the case.">
                {STATUS_CATEGORIES.map((item) => <SelectItem key={item} value={item}>{plainStatus(item)}</SelectItem>)}
            </SelectField>
        </DeskDialog>
    );
}

type CasePriority = { id: string; name: string; level: number; isDefault: boolean };

export function PrioritiesTab() {
    const list = useDeskList<CasePriority>("/case-priorities", "The case priorities couldn't be loaded.");
    const [editing, setEditing] = useState<CasePriority | "new" | null>(null);
    const remove = useDeskDelete("/case-priorities", "priority", list.load);
    const add = () => setEditing("new");
    return (
        <>
            <TabHeader note="How urgent a case is. Level 1 comes first in lists." addLabel="Add priority" onAdd={add} />
            <DeskTable list={list} columns={["Priority", "Level", "Default"]} empty="No case priorities yet" addLabel="Add priority" onAdd={add} exportName="Case priorities">
                {list.rows.map((priority) => (
                    <TableRow key={priority.id}>
                        <TableCell className="w-full font-medium">{priority.name}</TableCell>
                        <TableCell>{priority.level}</TableCell>
                        <TableCell>{priority.isDefault ? <Badge>Default</Badge> : "—"}</TableCell>
                        <TableCell><RowActions name={priority.name} onEdit={() => setEditing(priority)} onDelete={() => remove(priority, priority.name)} /></TableCell>
                    </TableRow>
                ))}
            </DeskTable>
            {editing ? <PriorityDialog priority={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={list.load} /> : null}
        </>
    );
}

function PriorityDialog({ priority, onClose, onSaved }: { priority: CasePriority | null; onClose: () => void; onSaved: () => unknown }) {
    const [name, setName] = useState(priority?.name ?? "");
    const [level, setLevel] = useState(String(priority?.level ?? 1));
    const [error, setError] = useState<string | null>(null);
    const { busy, run } = useDeskAction(onSaved);
    const save = async () => {
        if (!name.trim()) return setError("Enter a name.");
        const body = JSON.stringify({ name: name.trim(), level: Number(level) || 1 });
        const ok = await run(
            () => (priority ? apiFetch(`/case-priorities/${priority.id}`, { method: "PATCH", body }) : apiFetch("/case-priorities", { method: "POST", body })),
            priority ? "Priority saved" : "Priority added",
            "The priority couldn't be saved",
        );
        if (ok) onClose();
    };
    return (
        <DeskDialog title={priority ? "Edit case priority" : "Add case priority"} saving={busy} dirty={name !== (priority?.name ?? "") || level !== String(priority?.level ?? 1)} onClose={onClose} onSave={save}>
            <FormField id="case-priority-name" label="Name" required error={error}>
                <Input autoFocus value={name} placeholder="e.g. Urgent" onChange={(event) => { setName(event.target.value); setError(null); }} />
            </FormField>
            <FormField id="case-priority-level" label="Level" help="1 is the most urgent.">
                <Input type="number" min={1} className="w-24" value={level} onChange={(event) => setLevel(event.target.value)} />
            </FormField>
        </DeskDialog>
    );
}

type InboundAddress = { id: string; address: string; channel: string };
const INBOUND_CHANNELS = ["EMAIL", "WHATSAPP", "SMS"];

export function InboundAddressesTab() {
    const list = useDeskList<InboundAddress>("/case-inbound-addresses", "The inbound addresses couldn't be loaded.");
    const [editing, setEditing] = useState<InboundAddress | "new" | null>(null);
    const [showSetup, setShowSetup] = useState(false);
    const remove = useDeskDelete("/case-inbound-addresses", "address", list.load);
    const add = () => setEditing("new");
    return (
        <>
            <TabHeader
                note="A message sent to one of these addresses opens a case, or joins the case it replies to."
                addLabel="Add address"
                onAdd={add}
                extra={<Button size="sm" variant="outline" onClick={() => setShowSetup(true)}>How to connect</Button>}
            />
            <DeskTable list={list} columns={["Address", "Channel"]} empty="No inbound addresses yet" addLabel="Add address" onAdd={add} exportName="Case inbound addresses">
                {list.rows.map((row) => (
                    <TableRow key={row.id}>
                        <TableCell className="w-full font-medium">{row.address}</TableCell>
                        <TableCell>{channelLabel(row.channel)}</TableCell>
                        <TableCell><RowActions name={row.address} onEdit={() => setEditing(row)} onDelete={() => remove(row, row.address)} /></TableCell>
                    </TableRow>
                ))}
            </DeskTable>
            {editing ? <InboundDialog row={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={list.load} /> : null}
            {showSetup ? <InboundSetupDialog onClose={() => setShowSetup(false)} /> : null}
        </>
    );
}

function InboundDialog({ row, onClose, onSaved }: { row: InboundAddress | null; onClose: () => void; onSaved: () => unknown }) {
    const [address, setAddress] = useState(row?.address ?? "");
    const [channel, setChannel] = useState(row?.channel ?? "EMAIL");
    const [error, setError] = useState<string | null>(null);
    const { busy, run } = useDeskAction(onSaved);
    const save = async () => {
        if (!address.trim()) return setError(channel === "EMAIL" ? "Enter an email address." : "Enter a number.");
        const body = JSON.stringify({ address: address.trim(), channel });
        const ok = await run(
            () => (row ? apiFetch(`/case-inbound-addresses/${row.id}`, { method: "PATCH", body }) : apiFetch("/case-inbound-addresses", { method: "POST", body })),
            row ? "Address saved" : "Address added",
            "The address couldn't be saved",
        );
        if (ok) onClose();
    };
    return (
        <DeskDialog title={row ? "Edit inbound address" : "Add inbound address"} saving={busy} dirty={address !== (row?.address ?? "") || channel !== (row?.channel ?? "EMAIL")} onClose={onClose} onSave={save}>
            <SelectField id="case-inbound-channel" label="Channel" value={channel} onValueChange={setChannel}>
                {INBOUND_CHANNELS.map((item) => <SelectItem key={item} value={item}>{channelLabel(item)}</SelectItem>)}
            </SelectField>
            <FormField id="case-inbound-address" label={channel === "EMAIL" ? "Email address" : "Number"} required error={error}>
                <Input autoFocus value={address} placeholder={channel === "EMAIL" ? "support@yourcompany.com" : "+919876543210"} onChange={(event) => { setAddress(event.target.value); setError(null); }} />
            </FormField>
        </DeskDialog>
    );
}

// What the provider that receives the messages has to be told. The same facts as before, in a window.
function InboundSetupDialog({ onClose }: { onClose: () => void }) {
    const { user } = useAuth();
    const path = `/api/integrations/inbound/case-messages/${user?.tenantId ?? "{tenantId}"}`;
    const url = typeof window === "undefined" ? path : `${window.location.origin}${path}`;
    return (
        <StandardDialog open onClose={onClose} title="Connect inbound messages" maxWidth="sm" actions={<Button variant="outline" onClick={onClose}>Close</Button>}>
            <div className="space-y-3 text-sm">
                <p>Point your provider&apos;s inbound webhook at this address:</p>
                <div className="flex min-w-0 items-center gap-2">
                    <Input readOnly aria-label="Inbound webhook address" className="min-w-0 font-mono text-xs" value={url} onFocus={(event) => event.currentTarget.select()} />
                    <Button type="button" variant="outline" size="sm" onClick={() => navigator.clipboard?.writeText(url).then(() => toast.success("Copied"), () => toast.error("Could not copy"))}>
                        <Copy className="size-4" aria-hidden />Copy
                    </Button>
                </div>
                <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                    <li>Sign requests with the same signing secret as lead capture (Settings › Integrations › Lead capture).</li>
                    <li>A message to an address listed here that doesn&apos;t reply to an open case opens a new case in that address&apos;s queue and type.</li>
                    <li>A message to an address that isn&apos;t listed goes to the workspace&apos;s default queue.</li>
                </ul>
            </div>
        </StandardDialog>
    );
}
