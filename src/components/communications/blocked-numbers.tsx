"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { useAskText } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { PhoneText } from "@/components/common/phone-text";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { askedByPerson, blockedReasonLabel, type BlockedChannel, type BlockedNumber, type BlockedNumbersPage } from "@/lib/blocked-numbers";
import { formatWorkspaceDate } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import { useAuth } from "@/providers/auth-provider";

const WORDS: Record<BlockedChannel, { what: string; gets: string; flag: string }> = {
    PHONE: { what: "calls", gets: "no calls", flag: "Do not Call" },
    SMS: { what: "SMS messages", gets: "no SMS messages", flag: "Do not SMS" },
    WHATSAPP: { what: "WhatsApp messages", gets: "no WhatsApp campaigns or templates", flag: "Do not WhatsApp" },
};

/** The numbers that get no calls, SMS or WhatsApp messages: find one, add one, lift one with a reason. */
export function BlockedNumbers({ channel }: { channel: BlockedChannel }) {
    const words = WORDS[channel];
    const askText = useAskText();
    const { user } = useAuth();
    const canChange = Boolean((user as any)?.isTenantAdmin);
    const [page, setPage] = useState<BlockedNumbersPage | null>(null);
    const [failed, setFailed] = useState(false);
    const [search, setSearch] = useState("");
    const [found, setFound] = useState("");
    const [draft, setDraft] = useState<{ number: string; note: string } | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const latest = useRef(0);

    const read = useCallback(async (after?: string) => {
        const data = await apiFetch<BlockedNumbersPage>(`/communications/blocked-numbers?${new URLSearchParams({ channel, ...(found ? { search: found } : {}), ...(after ? { after } : {}) })}`);
        // Never "No blocked numbers" for an answer that isn't a list.
        if (!Array.isArray(data?.rows)) throw new Error("The list couldn't be read.");
        return data;
    }, [channel, found]);
    const load = useCallback(async () => {
        const asked = ++latest.current;
        setFailed(false);
        try { const data = await read(); if (asked === latest.current) setPage(data); } catch { if (asked === latest.current) setFailed(true); }
    }, [read]);
    useEffect(() => { void load(); }, [load]);

    const more = async () => {
        if (!page?.next) return;
        setBusy(true);
        try { const data = await read(page.next); setPage({ ...data, rows: [...page.rows, ...data.rows] }); } catch (error: any) { toast.error(error?.message || "The rest couldn't be loaded."); } finally { setBusy(false); }
    };
    const add = async () => {
        if (!draft) return;
        setBusy(true);
        try {
            const { already } = await apiFetch<{ already: boolean }>("/communications/blocked-numbers", { method: "POST", body: JSON.stringify({ channel, ...draft }) });
            if (already) toast.info("This number is on the list already."); else toast.success("Number blocked");
            setDraft(null);
            await load();
        } catch (error: any) { setProblem(error?.message || "The number couldn't be blocked."); } finally { setBusy(false); }
    };
    const lift = async (row: BlockedNumber) => {
        const reason = await askText({
            title: `Lift the block on ${row.address || "this number"}?`,
            description: `${askedByPerson(row.reason) ? `This person asked for ${words.gets}. Lift it only if they asked for them again. ` : ""}A lead with ${words.flag} switched on stays blocked.`,
            label: "Reason (kept in the audit log)", confirmLabel: "Lift block", required: true, destructive: true, validate: (value) => (value.trim().length < 3 ? "Say why." : null),
        });
        if (reason === null) return;
        setBusy(true);
        try {
            await apiFetch(`/communications/blocked-numbers/${encodeURIComponent(row.id)}/lift`, { method: "POST", body: JSON.stringify({ reason }) });
            toast.success("Block lifted");
        } catch (error: any) { toast.error(error?.message || "The block couldn't be lifted."); } finally { setBusy(false); }
        await load();
    };

    return (
        <div className="min-w-0 space-y-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <form className="flex min-w-0 gap-2" onSubmit={(event) => { event.preventDefault(); setFound(search.trim()); }}>
                    <Input className="w-60 min-w-0 max-w-full" type="tel" autoComplete="off" aria-label="Find a number" placeholder="Find a number" value={search} onChange={(event) => { setSearch(event.target.value); if (!event.target.value) setFound(""); }} />
                    <Button type="submit" variant="outline">Find</Button>
                </form>
                {canChange ? <Button type="button" variant="outline" disabled={busy} onClick={() => { setProblem(null); setDraft({ number: "", note: "" }); }}><Plus className="size-4" aria-hidden />Add number</Button> : null}
            </div>
            {failed ? <ErrorState variant="inline" description="The blocked numbers couldn't be loaded." onRetry={load} />
                : !page ? <TableSkeleton rows={3} columns={4} hasToolbar={false} />
                    : !page.rows.length ? <EmptyState variant="inline" kind={found ? "no-match" : "empty"} title={found ? "That number isn't blocked" : "No blocked numbers"} />
                        : (
                            <div className="overflow-hidden rounded-lg border bg-card">
                                <Table exportName={page.next ? undefined : `Numbers with ${words.gets}`}>
                                    <TableHeader><TableRow><TableHead>Number</TableHead><TableHead>Why</TableHead><TableHead>Since</TableHead><TableHead className="w-0"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                                    <TableBody autoPage={false}>
                                        {page.rows.map((row) => (
                                            <TableRow key={row.id}>
                                                <TableCell className="font-medium">{row.address ? <PhoneText value={row.address} /> : <span className="text-muted-foreground">Hidden</span>}</TableCell>
                                                <TableCell className="whitespace-normal">{blockedReasonLabel(row.reason)}</TableCell>
                                                <TableCell>{formatWorkspaceDate(row.createdAt)}</TableCell>
                                                <TableCell className="text-right">{canChange ? <Button type="button" size="xs" variant="outline" disabled={busy} aria-label={`Lift the block on ${row.address}`} onClick={() => lift(row)}>Lift…</Button> : null}</TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                        )}
            {page?.next ? <div className="flex items-center gap-3 text-sm text-muted-foreground"><Button variant="outline" size="sm" disabled={busy} onClick={more}>Show more</Button>{formatCount(page.rows.length)} of {formatCount(page.total)}</div> : null}
            <StandardDialog
                open={draft !== null} onClose={() => { if (!busy) setDraft(null); }} title="Block a number" subtitle={`It gets ${words.gets} until an admin lifts the block.`} maxWidth="xs"
                actions={<><Button type="button" variant="outline" disabled={busy} onClick={() => setDraft(null)}>Cancel</Button><Button type="submit" form={`block-number-${channel}`} isLoading={busy}>Block number</Button></>}
            >
                <UnsavedGuard dirty={Boolean(draft?.number.trim() || draft?.note.trim())} pending={busy} />
                <form id={`block-number-${channel}`} className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (!busy) void add(); }}>
                    <FormField id={`block-number-${channel}-number`} label="Phone number" required error={problem}><Input type="tel" autoComplete="off" placeholder="+911234567890" value={draft?.number ?? ""} onChange={(event) => { setProblem(null); setDraft((current) => (current ? { ...current, number: event.target.value } : current)); }} /></FormField>
                    <FormField id={`block-number-${channel}-note`} label="Why"><Input maxLength={200} value={draft?.note ?? ""} onChange={(event) => setDraft((current) => (current ? { ...current, note: event.target.value } : current))} /></FormField>
                </form>
            </StandardDialog>
        </div>
    );
}
