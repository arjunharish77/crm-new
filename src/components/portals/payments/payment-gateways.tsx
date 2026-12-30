"use client";

import { useState } from "react";
import { Copy, MoreHorizontal, Pencil, Plus } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { FormField } from "@/components/common/form-field";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { Gateway } from "@/lib/portals/payments";
import { listPath, paymentsApi, type Connection, type ConnectionsAnswer, type GatewayChoice, type PaymentChoices } from "./payments-api";
import { FormWindow, LoadFailed, useAnswer, useDoing } from "./shared";

/** The workspace's own accounts at payment gateways: the money goes straight there. Keys are typed in and never shown again. */
export function PaymentGateways() {
    const answer = useAnswer<ConnectionsAnswer>(listPath("connections")), choices = useAnswer<PaymentChoices>(listPath("choices")), { doing, run } = useDoing(), confirm = useConfirm(), [editing, setEditing] = useState<Connection | "new" | null>(null), [help, setHelp] = useState<string | null>(null), data = answer.data;
    const check = (id: string) => run(id, async () => { const { ok, note } = await paymentsApi.checkConnection(id); if (ok) toast.success("The keys work"); else toast.error(note ?? "The keys don't work."); }, null, answer.load);
    const turn = async (row: Connection) => {
        const off = row.status === "ACTIVE";
        if (off && !(await confirm({ title: `Switch "${row.name}" off?`, description: "Nobody can pay with it any more. Refunds and payments already under way go on.", confirmLabel: "Switch off", destructive: true }))) return;
        await run(row.id, () => paymentsApi.changeConnection(row.id, { status: off ? "OFF" : "ACTIVE" }), off ? "Switched off" : "Switched on", answer.load);
    };
    const remove = async (row: Connection) => { if (await confirm({ title: `Delete "${row.name}"?`, description: "Its keys are deleted too.", confirmLabel: "Delete connection", destructive: true })) await run(row.id, () => paymentsApi.deleteConnection(row.id), "Connection deleted", answer.load); };
    const portalName = (id: string | null) => (id ? choices.data?.portals.find((portal) => portal.id === id)?.name ?? "One portal" : "All portals"), shown = data?.connections.find((row) => row.id === help);
    const add = data?.canChange ? <Button size="sm" onClick={() => setEditing("new")}><Plus className="size-4" />Connect a gateway</Button> : null;
    return (
        <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2"><p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">Your own account at a payment gateway. The money goes straight to you. The test address of a portal uses a test account, the real address a real one.</p>{data?.connections.length ? add : null}</div>
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={3} columns={5} hasToolbar={false} /> : (
                <div className="overflow-hidden rounded-lg border bg-card">
                    {data.connections.length ? (
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>For</TableHead><TableHead>Money</TableHead><TableHead>Keys</TableHead><TableHead>Last message</TableHead><TableHead className="w-0"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                            <TableBody>{data.connections.map((row) => {
                                const keys = row.checkOk === null ? { tone: "neutral" as const, label: "Not checked" } : row.checkOk ? { tone: "success" as const, label: "Working" } : { tone: "danger" as const, label: "Not working" };
                                return (
                                    <TableRow key={row.id}>
                                        <TableCell><span className="block max-w-56"><span className="block truncate font-medium" title={row.name}>{row.name}</span><span className="block truncate text-xs text-muted-foreground">{row.providerName}{row.isMain ? ", new payments go here" : ""}</span></span></TableCell>
                                        <TableCell><span className="block max-w-48 truncate">{portalName(row.portalId)}</span></TableCell>
                                        <TableCell><StatusBadge tone={row.status === "OFF" ? "neutral" : row.mode === "LIVE" ? "success" : "warning"}>{row.status === "OFF" ? "Off" : row.mode === "LIVE" ? "Real" : "Test"}</StatusBadge></TableCell>
                                        <TableCell><span title={row.checkNote ?? undefined}><StatusBadge tone={keys.tone}>{keys.label}</StatusBadge>{row.checkNote ? <span className="block max-w-56 truncate text-xs text-muted-foreground">{row.checkNote}</span> : null}</span></TableCell>
                                        <TableCell className="whitespace-nowrap">{row.lastMessageAt ? formatWorkspaceDateTime(row.lastMessageAt) : <Button variant="link" className="h-auto p-0 max-md:h-auto max-md:px-0" onClick={() => setHelp(row.id)}>Set it up</Button>}</TableCell>
                                        <TableCell>{data.canChange ? (
                                            <div className="flex items-center justify-end gap-1">
                                                <Button size="xs" variant="ghost" isLoading={doing === row.id} onClick={() => void check(row.id)}>Check</Button>
                                                <IconButton label={`Edit ${row.name}`} onClick={() => setEditing(row)}><Pencil className="size-4" /></IconButton>
                                                <DropdownMenu>
                                                    <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={`More for ${row.name}`}><MoreHorizontal className="size-4" /></Button></DropdownMenuTrigger>
                                                    <DropdownMenuContent align="end">
                                                        <DropdownMenuItem onSelect={() => setHelp(row.id)}>Set up messages</DropdownMenuItem>
                                                        {row.status === "ACTIVE" && !row.isMain ? <DropdownMenuItem onSelect={() => void run(row.id, () => paymentsApi.changeConnection(row.id, { isMain: true }), "New payments go here now", answer.load)}>Use for new payments</DropdownMenuItem> : null}
                                                        <DropdownMenuItem onSelect={() => void turn(row)}>{row.status === "ACTIVE" ? "Switch off" : "Switch on"}</DropdownMenuItem>
                                                        <DropdownMenuItem className="text-destructive" onSelect={() => void remove(row)}>Delete</DropdownMenuItem>
                                                    </DropdownMenuContent>
                                                </DropdownMenu>
                                            </div>
                                        ) : null}</TableCell>
                                    </TableRow>
                                );
                            })}</TableBody>
                        </Table>
                    ) : <EmptyState variant="inline" title="No payment gateway yet" description={data.canChange ? "Until one is connected, portals say that paying online isn't possible yet." : "A workspace admin can connect one."} action={add} />}
                </div>
            )}
            {editing && data ? <ConnectWindow row={editing === "new" ? null : editing} gateways={data.gateways} choices={choices.data} onClose={() => setEditing(null)} onSaved={(id) => { void answer.load(); if (id) setHelp(id); }} /> : null}
            {shown ? (
                <StandardDialog open onClose={() => setHelp(null)} title={`Messages from ${shown.providerName}`} maxWidth="sm" actions={<Button variant="outline" onClick={() => setHelp(null)}>Close</Button>}>
                    <div className="space-y-3 text-sm">
                        <p>So that a payment counts at once, {shown.providerName} has to tell the CRM about it. Add this address there:</p>
                        <div className="flex items-center gap-2"><Input readOnly value={shown.messageAddress} aria-label="Address for messages" onFocus={(event) => event.currentTarget.select()} /><IconButton label="Copy the address" variant="outline" onClick={() => void navigator.clipboard.writeText(shown.messageAddress).then(() => toast.success("Address copied"), () => toast.error("Select the address and copy it yourself."))}><Copy className="size-4" /></IconButton></div>
                        <p>{shown.messageSetup}</p>
                        <p className="text-muted-foreground">{shown.lastMessageAt ? `Last message: ${formatWorkspaceDateTime(shown.lastMessageAt)}.` : "No message has come yet."} Without messages the CRM still asks the gateway by itself, a little later.</p>
                    </div>
                </StandardDialog>
            ) : null}
        </div>
    );
}

export function ConnectWindow({ row, gateways, choices, onClose, onSaved }: { row: Connection | null; gateways: GatewayChoice[]; choices: PaymentChoices | null; onClose: () => void; onSaved: (id: string | null) => void }) {
    const [first] = useState({ provider: row?.provider ?? gateways[0].provider, name: row?.name ?? "", mode: row?.mode ?? ("TEST" as "TEST" | "LIVE"), portalId: row?.portalId ?? null, keys: {} as Record<string, string> }), [form, setForm] = useState(first), set = (change: Partial<typeof form>) => setForm((old) => ({ ...old, ...change }));
    const gateway = gateways.find((entry) => entry.provider === form.provider) ?? gateways[0];
    const save = async () => {
        const typed = Object.fromEntries(Object.entries(form.keys).filter(([, value]) => value.trim()));
        const done = row ? { id: null, ...(await paymentsApi.changeConnection(row.id, { name: form.name, ...(Object.keys(typed).length ? { keys: typed } : {}) })) } : await paymentsApi.connect({ provider: form.provider, portalId: form.portalId, name: form.name || gateway.name, mode: form.mode, keys: typed });
        if (done.ok) toast.success(row ? "Connection saved" : "Connected. The keys work."); else toast.warning(`Saved, but the keys don't work yet: ${done.note}`);
        onSaved(done.id);
    };
    return (
        <FormWindow title={row ? "Edit connection" : "Connect a gateway"} saveLabel={row ? "Save changes" : "Connect"} maxWidth="sm" dirty={JSON.stringify(form) !== JSON.stringify(first)} onClose={onClose} save={save}>
            {(errors) => <>
                {row ? <p className="text-sm text-muted-foreground">{row.providerName}, {row.mode === "LIVE" ? "real money" : "test"}. For another account or gateway, connect a new one.</p> : <>
                    <div className="grid gap-3 sm:grid-cols-2">
                        <SelectField id="gateway" label="Gateway" required value={form.provider} onValueChange={(value) => set({ provider: value as Gateway, keys: {} })}>{gateways.map((entry) => <SelectItem key={entry.provider} value={entry.provider}>{entry.name}</SelectItem>)}</SelectField>
                        <SelectField id="gateway-mode" label="Account" required value={form.mode} onValueChange={(value) => set({ mode: value as "TEST" | "LIVE" })} error={errors.mode}><SelectItem value="TEST">Test account</SelectItem><SelectItem value="LIVE">Real account</SelectItem></SelectField>
                    </div>
                    <SelectField id="gateway-portal" label="Portal" value={form.portalId ?? "ALL"} onValueChange={(value) => set({ portalId: value === "ALL" ? null : value })} help="A portal with its own connection uses that one."><SelectItem value="ALL">All portals</SelectItem>{(choices?.portals ?? []).map((portal) => <SelectItem key={portal.id} value={portal.id}>{portal.name}</SelectItem>)}</SelectField>
                </>}
                <FormField id="gateway-name" label="Name" error={errors.name} help="For your team, for example the account it belongs to."><Input value={form.name} maxLength={120} placeholder={row ? undefined : gateway.name} onChange={(event) => set({ name: event.target.value })} /></FormField>
                {gateway.keyFields.map((field) => <FormField key={field.key} id={`gateway-${field.key}`} label={field.label} required={!row} error={errors[`keys.${field.key}`]} help={field.help}><Input type={field.secret ? "password" : "text"} autoComplete={field.secret ? "new-password" : "off"} spellCheck={false} value={form.keys[field.key] ?? ""} placeholder={row?.keysSaved.includes(field.key) ? "Saved. Type to replace it" : undefined} onChange={(event) => set({ keys: { ...form.keys, [field.key]: event.target.value } })} /></FormField>)}
                {gateway.currencies !== "ALL" ? <p className="text-xs text-muted-foreground">Takes payments in {gateway.currencies.join(", ")}.</p> : null}
            </>}
        </FormWindow>
    );
}
