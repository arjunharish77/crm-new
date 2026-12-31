"use client";

import { useCallback, useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { FormField } from "@/components/common/form-field";
import { Section } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ChoiceList } from "@/components/targets/choice-list";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { apiFetch } from "@/lib/api";
import type { SourceSettings } from "@/lib/capture/sources";
import { formatWorkspaceDate, formatWorkspaceDateInput } from "@/lib/date-format";
import type { SpendShown } from "@/lib/server/capture/spend";
import { API, send, words } from "./shared";
import type { PartProps } from "./source-setup";

type Way = "TYPED" | "PRICE" | "ACCOUNT";
const wayOf = (settings: SourceSettings): Way => (settings.spend ? "ACCOUNT" : settings.pricePerLead !== null ? "PRICE" : "TYPED");
const money = (amount: number, currency: string) => new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: 2, minimumFractionDigits: 0 }).format(amount);
const day = (value: string) => formatWorkspaceDate(`${value}T12:00:00Z`);

/** What the source costs: from its ad account, a price per new lead, or typed in for a period. */
export function SourceCosts({ source, options, draft, onChange, disabled }: PartProps) {
    const confirm = useConfirm(), { settings } = draft, set = (patch: Partial<SourceSettings>) => onChange({ ...draft, settings: { ...settings, ...patch } });
    const [way, setWay] = useState<Way>(wayOf(settings)), [page, setPage] = useState<{ spend: SpendShown[]; currency: string } | null>(null), [failed, setFailed] = useState(false), [campaigns, setCampaigns] = useState<Array<{ id: string; name: string; amount: number }> | null>(null), [failure, setFailure] = useState<string | null>(null);
    const today = formatWorkspaceDateInput(new Date()), [adding, setAdding] = useState<{ fromDay: string; toDay: string; amount: string; note: string } | null>(null), [saving, setSaving] = useState(false);
    const path = `${API}/${source.id}/spend`, load = useCallback(() => apiFetch<{ spend: SpendShown[]; currency: string }>(path).then(setPage, () => setFailed(true)), [path]);
    useEffect(() => { void load(); }, [load]);
    // Discard puts the saved way back.
    const saved = wayOf(source.settings), changed = JSON.stringify([settings.spend, settings.pricePerLead]) !== JSON.stringify([source.settings.spend, source.settings.pricePerLead]);
    useEffect(() => { if (!changed) setWay(saved); }, [changed, saved]);
    const { spend } = settings, connectionId = spend?.connectionId, accountId = spend?.accountId;
    useEffect(() => {
        if (!connectionId || !accountId) { setCampaigns(null); return; }
        let left = false;
        setCampaigns(null); setFailure(null);
        apiFetch<{ campaigns: Array<{ id: string; name: string; amount: number }> }>(`${API}/connections/${connectionId}/campaigns?account=${accountId}`).then((answer) => { if (!left) setCampaigns(answer.campaigns); }, (error) => { if (!left) { setCampaigns([]); setFailure(words(error, "The campaigns couldn't be loaded.")); } });
        return () => { left = true; };
    }, [connectionId, accountId]);
    const accounts = options.connections.flatMap((connection) => connection.accounts.map((account) => ({ key: `${connection.id}|${account.id}`, label: `${account.name || account.id} (${connection.kind === "META" ? "Meta" : "Google Ads"}${account.currency ? `, ${account.currency}` : ""})` })));
    const chooseWay = (next: Way) => { setWay(next); set(next === "PRICE" ? { spend: null, pricePerLead: settings.pricePerLead ?? 0 } : next === "TYPED" ? { spend: null, pricePerLead: null } : { pricePerLead: null }); };
    const add = async () => {
        if (!adding || saving) return;
        setSaving(true); setFailure(null);
        try { const { spend: list } = await apiFetch<{ spend: SpendShown[] }>(path, send("POST", { ...adding, amount: Number(adding.amount) })); setPage((now) => now && { ...now, spend: list }); setAdding(null); toast.success("Cost added"); } catch (error) { setFailure(words(error, "The cost couldn't be added.")); } finally { setSaving(false); }
    };
    const remove = async (item: SpendShown) => {
        if (!(await confirm({ title: "Delete this cost?", description: `${money(item.amount, page!.currency)} for ${day(item.fromDay)} to ${day(item.toDay)} no longer counts in the reports.`, confirmLabel: "Delete", destructive: true }))) return;
        try { const { spend: list } = await apiFetch<{ spend: SpendShown[] }>(`${path}/${item.id}`, { method: "DELETE" }); setPage((now) => now && { ...now, spend: list }); toast.success("Cost deleted"); } catch (error) { toast.error(words(error, "The cost couldn't be deleted.")); }
    };
    const currency = page?.currency ?? "INR";
    return (
        <Card className="max-w-5xl gap-0 px-4 py-1">
            <Section layout="split" title="How it is paid" description="The reports work out what a lead, an opportunity and an enrolment cost.">
                <Select value={way} disabled={disabled} onValueChange={(value) => chooseWay(value as Way)}>
                    <SelectTrigger className="w-80 max-w-full" aria-label="How it is paid"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="TYPED">Costs are typed in below</SelectItem><SelectItem value="PRICE">A fixed price for each new lead</SelectItem><SelectItem value="ACCOUNT">Read from the ad account</SelectItem></SelectContent>
                </Select>
                {way === "PRICE" ? <div className="flex items-center gap-2 text-sm"><Input type="number" inputMode="decimal" min={0} step="any" className="w-32" aria-label="Price for each new lead" value={settings.pricePerLead ?? ""} disabled={disabled} onChange={(event) => set({ pricePerLead: event.target.value === "" ? 0 : Math.max(0, Number(event.target.value) || 0) })} /><span>{currency} for each new lead</span></div> : null}
                {way === "ACCOUNT" ? accounts.length ? (
                    <div className="grid gap-3 md:grid-cols-2">
                        <FormField id="cost-account" label="Ad account" required>
                            <Select value={spend ? `${spend.connectionId}|${spend.accountId}` : ""} disabled={disabled} onValueChange={(value) => { const [connection, account] = value.split("|"); set({ pricePerLead: null, spend: { connectionId: connection, accountId: account, campaigns: [] } }); }}><SelectTrigger className="w-full" aria-label="Ad account"><SelectValue placeholder="Choose" /></SelectTrigger><SelectContent>{accounts.map((item) => <SelectItem key={item.key} value={item.key}>{item.label}</SelectItem>)}</SelectContent></Select>
                        </FormField>
                        {spend ? <div className="space-y-1"><Label>Campaigns</Label><ChoiceList label="Campaigns" placeholder={campaigns === null ? "Loading…" : "All campaigns of the account"} value={spend.campaigns} options={[...(campaigns ?? []).map((item) => ({ id: item.id, label: `${item.name || item.id}, ${money(item.amount, currency)}` })), ...spend.campaigns.filter((id) => !(campaigns ?? []).some((item) => item.id === id)).map((id) => ({ id, label: id }))]} onChange={(list) => set({ spend: { ...spend, campaigns: list } })} />{failure && !adding ? <p role="alert" className="text-xs text-destructive">{failure}</p> : <p className="text-xs text-muted-foreground">With their costs of the last 90 days. Read again four times a day.</p>}</div> : null}
                    </div>
                ) : <p className="text-sm">No connection opens an ad account yet. Add one under Connections on the Lead sources page.</p> : null}
            </Section>
            <Section layout="split" title="Costs" description="Something that isn't in the ad account, such as an agency's fee, can be typed in as well." actions={<Button variant="outline" disabled={!page} onClick={() => { setFailure(null); setAdding({ fromDay: `${today.slice(0, 8)}01`, toDay: today, amount: "", note: "" }); }}>Add cost</Button>}>
                {failed ? <p className="text-sm text-destructive">The costs couldn&apos;t be loaded. Reload the page.</p> : page?.spend.length ? (
                    <div className="overflow-hidden rounded-lg border">
                        <Table>
                            <TableHeader><TableRow><TableHead>Days</TableHead><TableHead className="w-1/2 max-md:hidden">From</TableHead><TableHead className="text-right">Cost</TableHead><TableHead className="w-12"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                            <TableBody>{page.spend.map((item) => (
                                <TableRow key={item.id}>
                                    <TableCell className="whitespace-nowrap">{item.fromDay === item.toDay ? day(item.fromDay) : `${day(item.fromDay)} to ${day(item.toDay)}`}</TableCell>
                                    <TableCell className="max-w-0 truncate text-muted-foreground max-md:hidden">{item.origin === "TYPED" ? item.note || "Typed in" : `${item.origin === "META" ? "Meta" : "Google Ads"}, ${item.campaigns} ${item.campaigns === 1 ? "campaign" : "campaigns"}`}</TableCell>
                                    <TableCell className="text-right tabular-nums">{money(item.amount, currency)}</TableCell>
                                    <TableCell className="text-right">{item.origin === "TYPED" ? <Button variant="ghost" size="icon" className="size-7 max-md:size-10" aria-label={`Delete the cost of ${day(item.fromDay)}`} onClick={() => void remove(item)}><Trash2 className="size-4" aria-hidden /></Button> : null}</TableCell>
                                </TableRow>
                            ))}</TableBody>
                        </Table>
                    </div>
                ) : <p className="text-sm text-muted-foreground">{page ? "No costs yet." : "Loading…"}</p>}
            </Section>
            {adding ? (
                <StandardDialog open maxWidth="xs" onClose={() => setAdding(null)} title="Add cost" subtitle="It is spread evenly over the days." actions={<><Button variant="outline" onClick={() => setAdding(null)} disabled={saving}>Cancel</Button><Button isLoading={saving} disabled={!adding.amount || !adding.fromDay || !adding.toDay} onClick={() => void add()}>Add cost</Button></>}>
                    <UnsavedGuard dirty={!!(adding.amount || adding.note)} pending={saving} />
                    <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (adding.amount) void add(); }}>
                        <div className="grid grid-cols-2 gap-3">
                            <FormField id="cost-from" label="From" required><Input type="date" value={adding.fromDay} onChange={(event) => setAdding({ ...adding, fromDay: event.target.value })} /></FormField>
                            <FormField id="cost-to" label="To" required><Input type="date" value={adding.toDay} onChange={(event) => setAdding({ ...adding, toDay: event.target.value })} /></FormField>
                        </div>
                        <FormField id="cost-amount" label={`Cost in ${currency}`} required error={failure}><Input type="number" inputMode="decimal" min={0} step="any" autoFocus value={adding.amount} onChange={(event) => setAdding({ ...adding, amount: event.target.value })} /></FormField>
                        <FormField id="cost-note" label="Note"><Input maxLength={300} placeholder="For example the monthly fee" value={adding.note} onChange={(event) => setAdding({ ...adding, note: event.target.value })} /></FormField>
                        <button type="submit" hidden aria-hidden tabIndex={-1} />
                    </form>
                </StandardDialog>
            ) : null}
        </Card>
    );
}
