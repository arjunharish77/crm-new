"use client";

import { useState } from "react";
import { Pencil, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { API, send, words, type ConnectionShown } from "./shared";

/** What a connection needs from the admin, in one line; null when all is well. */
function trouble(item: ConnectionShown): string | null {
    if (item.lastError) return item.lastError;
    if (item.config.missing?.length) return `The access token lacks: ${item.config.missing.join(", ")}.`;
    if (item.kind === "META" && item.config.hook && !item.config.hook.on) return item.config.hook.note ?? "Meta doesn't send new leads yet. They are fetched once an hour.";
    return null;
}

export function ConnectionsTab({ connections, onChange, onAdd, onEdit }: { connections: ConnectionShown[]; onChange: (connections: ConnectionShown[]) => void; onAdd: () => void; onEdit: (connection: ConnectionShown) => void }) {
    const confirm = useConfirm(), [busy, setBusy] = useState<string | null>(null);
    const run = async (id: string, work: () => Promise<{ connections: ConnectionShown[] }>, done: string) => {
        setBusy(id);
        try { onChange((await work()).connections); toast.success(done); } catch (error) { toast.error(words(error, "That didn't work. Try again.")); } finally { setBusy(null); }
    };
    const remove = async (item: ConnectionShown) => {
        if (await confirm({ title: `Delete “${item.name}”?`, description: "Its keys are deleted from the CRM. Leads and costs that came through it stay.", confirmLabel: "Delete", destructive: true })) await run(item.id, () => apiFetch(`${API}/connections/${item.id}`, { method: "DELETE" }), "Connection deleted");
    };
    if (!connections.length) return <EmptyState title="No connection yet" description="Connect your Meta app to take in leads from Facebook and Instagram. A Google Ads connection is only needed to read what your ads cost." action={<Button variant="outline" onClick={onAdd}>Add connection</Button>} />;
    return (
        <Card className="gap-0 overflow-hidden py-0">
            <Table data-phone-cards>
                <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Kind</TableHead><TableHead>Opens</TableHead><TableHead>State</TableHead><TableHead>Checked</TableHead><TableHead className="w-28"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                <TableBody>
                    {connections.map((item) => {
                        const wrong = trouble(item), pages = item.config.pages?.length ?? 0, accounts = item.config.accounts?.length ?? 0;
                        return (
                            <TableRow key={item.id}>
                                <TableCell data-label="Name" className="font-medium">{item.name}</TableCell>
                                <TableCell data-label="Kind">{item.kind === "META" ? "Meta" : "Google Ads"}</TableCell>
                                <TableCell data-label="Opens">{[...(item.kind === "META" ? [`${pages} ${pages === 1 ? "page" : "pages"}`] : []), `${accounts} ad ${accounts === 1 ? "account" : "accounts"}`].join(", ")}</TableCell>
                                <TableCell data-label="State">
                                    <div className="min-w-0 whitespace-normal max-md:text-right">
                                        <StatusBadge tone={item.lastError ? "danger" : wrong ? "warning" : "success"}>{item.lastError ? "Not working" : wrong ? "Needs a look" : "Working"}</StatusBadge>
                                        {wrong ? <p className="mt-1 max-w-xl text-xs text-muted-foreground">{wrong}</p> : null}
                                        {item.config.unmatched && !wrong ? <p className="mt-1 max-w-xl text-xs text-muted-foreground">A lead came from a form that no source takes ({formatWorkspaceDateTime(item.config.unmatched.at)}). Add a source for all forms of the page to take these in.</p> : null}
                                    </div>
                                </TableCell>
                                <TableCell data-label="Checked" className="whitespace-nowrap">{item.lastCheckedAt ? formatWorkspaceDateTime(item.lastCheckedAt) : "—"}</TableCell>
                                <TableCell>
                                    <div className="flex justify-end gap-1">
                                        {item.kind === "META" ? <Button variant="ghost" size="icon" className="size-7 max-md:size-10" disabled={busy === item.id} aria-label={`Check ${item.name}`} title="Ask Meta again to send new leads" onClick={() => void run(item.id, () => apiFetch(`${API}/connections/${item.id}/hook`, send("POST")), "Checked with Meta")}><RefreshCw className="size-4" aria-hidden /></Button> : null}
                                        <Button variant="ghost" size="icon" className="size-7 max-md:size-10" aria-label={`Edit ${item.name}`} onClick={() => onEdit(item)}><Pencil className="size-4" aria-hidden /></Button>
                                        <Button variant="ghost" size="icon" className="size-7 max-md:size-10" disabled={busy === item.id} aria-label={`Delete ${item.name}`} onClick={() => void remove(item)}><Trash2 className="size-4" aria-hidden /></Button>
                                    </div>
                                </TableCell>
                            </TableRow>
                        );
                    })}
                </TableBody>
            </Table>
        </Card>
    );
}
