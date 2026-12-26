"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { CHANNELS, type Campaign, type Channel } from "@/components/marketing/campaign-shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount, formatMoney, formatPercent, workspaceCurrency } from "@/lib/display/format";

type CostScopeType = "CAMPAIGN" | "JOURNEY" | "CHANNEL";
type CostType = "PLANNED_BUDGET" | "ACTUAL_SPEND" | "PER_SEND_RATE";
type CostEntry = {
    id: string;
    scopeType: CostScopeType;
    scopeId: string | null;
    channel: Channel | null;
    costType: CostType;
    amount: number | string;
    currency: string;
    periodStart: string | null;
    periodEnd: string | null;
    notes: string | null;
    createdAt: string;
};
type RoiSummary = {
    scopeType: "CAMPAIGN" | "JOURNEY";
    actualSpend: number;
    plannedBudget: number;
    costBasis: number;
    sent: number;
    failed: number;
    attributedRevenue: number | null;
    wonOpportunities: number | null;
    costPerSend: number | null;
    roi: number | null;
};

const COST_TYPES: Array<{ value: CostType; label: string }> = [
    { value: "ACTUAL_SPEND", label: "Actual spend" },
    { value: "PLANNED_BUDGET", label: "Planned budget" },
    { value: "PER_SEND_RATE", label: "Cost per message" },
];

const emptyCostDraft = { scopeType: "CAMPAIGN" as CostScopeType, scopeId: "", channel: "EMAIL" as Channel, costType: "ACTUAL_SPEND" as CostType, amount: "", currency: "", periodStart: "", periodEnd: "", notes: "" };

// Costs & ROI (UI/UX plan decision 33): what campaigns and journeys cost, and the
// return on that spend. The API can add and delete cost entries but not edit them, so a wrong
// entry is deleted and added again.
export function CostsPanel({ campaigns, journeysEnabled }: { campaigns: Campaign[]; journeysEnabled: boolean }) {
    const confirm = useConfirm();
    const [entries, setEntries] = useState<CostEntry[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [journeys, setJourneys] = useState<Array<{ id: string; name: string }>>([]);
    const [roiScope, setRoiScope] = useState("");
    const [roi, setRoi] = useState<RoiSummary | null>(null);
    const [roiState, setRoiState] = useState<"idle" | "loading" | "ready" | "error">("idle");
    const [dialogOpen, setDialogOpen] = useState(false);
    const [draft, setDraft] = useState(emptyCostDraft);
    const [errors, setErrors] = useState<Partial<Record<"scopeId" | "amount" | "currency" | "period", string>>>({});
    const [saving, setSaving] = useState(false);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            const data = await apiFetch<CostEntry[]>("/marketing/cost-entries");
            setEntries(Array.isArray(data) ? data : []);
        } catch {
            setFailed(true);
        }
    }, []);

    useEffect(() => {
        load();
        if (journeysEnabled) apiFetch<any[]>("/marketing/journeys").then((data) => setJourneys(Array.isArray(data) ? data.map((item) => ({ id: item.id, name: item.name })) : [])).catch(() => setJourneys([]));
    }, [load, journeysEnabled]);

    const nextRoiSignal = useAbortableRequest();
    const loadRoi = useCallback(async (scope: string) => {
        const signal = nextRoiSignal();
        const [scopeType, scopeId] = scope.split(":");
        if (!scopeType || !scopeId) { setRoiState("idle"); return; }
        setRoiState("loading");
        try {
            const data = await apiFetch<RoiSummary>(`/marketing/cost-entries/roi?scopeType=${scopeType}&scopeId=${encodeURIComponent(scopeId)}`, { signal });
            setRoi(data);
            setRoiState("ready");
        } catch {
            if (!signal.aborted) setRoiState("error");
        }
    }, [nextRoiSignal]);

    // Default the summary to the first campaign once there is one.
    const defaultScope = campaigns[0] ? `CAMPAIGN:${campaigns[0].id}` : journeys[0] ? `JOURNEY:${journeys[0].id}` : "";
    const activeScope = roiScope || defaultScope;
    useEffect(() => { loadRoi(activeScope); }, [activeScope, loadRoi]);

    const scopeName = (entry: Pick<CostEntry, "scopeType" | "scopeId" | "channel">) => {
        if (entry.scopeType === "CAMPAIGN") return campaigns.find((item) => item.id === entry.scopeId)?.name ?? "Deleted campaign";
        if (entry.scopeType === "JOURNEY") return journeys.find((item) => item.id === entry.scopeId)?.name ?? "Journey";
        return `${CHANNELS.find((item) => item.value === entry.channel)?.label ?? "All"} channel`;
    };

    const openAdd = () => {
        const [scopeType, scopeId] = activeScope.split(":");
        setDraft({ ...emptyCostDraft, scopeType: (scopeType as CostScopeType) || "CAMPAIGN", scopeId: scopeId ?? "", currency: workspaceCurrency() });
        setErrors({});
        setDialogOpen(true);
    };

    const save = async () => {
        const next: typeof errors = {};
        if (draft.scopeType !== "CHANNEL" && !draft.scopeId) next.scopeId = `Choose a ${draft.scopeType === "JOURNEY" ? "journey" : "campaign"}.`;
        const amount = Number(draft.amount);
        if (!draft.amount.trim() || !Number.isFinite(amount) || amount <= 0) next.amount = "Enter an amount above 0.";
        if (!/^[A-Za-z]{3}$/.test(draft.currency.trim())) next.currency = "Use a 3-letter currency code, such as INR.";
        if (draft.periodStart && draft.periodEnd && draft.periodEnd < draft.periodStart) next.period = "The end date must be on or after the start date.";
        setErrors(next);
        if (Object.keys(next).length) return;
        setSaving(true);
        try {
            const created = await apiFetch<CostEntry>("/marketing/cost-entries", {
                method: "POST",
                body: JSON.stringify({
                    scopeType: draft.scopeType,
                    scopeId: draft.scopeType === "CHANNEL" ? null : draft.scopeId,
                    channel: draft.scopeType === "CHANNEL" ? draft.channel : null,
                    costType: draft.costType,
                    amount,
                    currency: draft.currency.trim().toUpperCase(),
                    periodStart: draft.periodStart || null,
                    periodEnd: draft.periodEnd || null,
                    notes: draft.notes.trim() || null,
                }),
            });
            setEntries((current) => [created, ...(current ?? [])]);
            setDialogOpen(false);
            toast.success("Cost added");
            loadRoi(activeScope);
        } catch (error: any) {
            toast.error(error?.message || "The cost couldn't be added");
        } finally {
            setSaving(false);
        }
    };

    const remove = async (entry: CostEntry) => {
        const label = COST_TYPES.find((item) => item.value === entry.costType)?.label.toLowerCase() ?? "cost";
        const ok = await confirm({
            title: `Delete the ${formatMoney(entry.amount, { currency: entry.currency })} ${label} for ${scopeName(entry)}?`,
            description: "Spend and return figures are worked out again without it.",
            confirmLabel: "Delete cost",
            destructive: true,
        });
        if (!ok) return;
        try {
            await apiFetch(`/marketing/cost-entries/${entry.id}`, { method: "DELETE" });
            setEntries((current) => (current ?? []).filter((item) => item.id !== entry.id));
            toast.success("Cost deleted");
            loadRoi(activeScope);
        } catch (error: any) {
            toast.error(error?.message || "The cost couldn't be deleted");
        }
    };

    const period = (entry: CostEntry) => {
        if (!entry.periodStart && !entry.periodEnd) return "—";
        const day = (value: string | null) => (value ? String(value).slice(0, 10) : "…");
        return `${day(entry.periodStart)} to ${day(entry.periodEnd)}`;
    };

    const stat = (label: string, value: string, hint?: string) => (
        <div className="min-w-0 rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">{label}</p>
            <p className="text-lg font-semibold tabular-nums">{value}</p>
            {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
        </div>
    );

    return (
        <div className="min-w-0 space-y-3">
            <Card className="rounded-xl">
                <CardHeader className="flex min-w-0 flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                        <CardTitle className="text-base">Return on spend</CardTitle>
                        <p className="text-sm text-muted-foreground">Uses actual spend, or the planned budget when no spend is logged yet.</p>
                    </div>
                    <Select value={activeScope} onValueChange={setRoiScope} disabled={!campaigns.length && !journeys.length}>
                        <SelectTrigger className="w-64 max-w-full" aria-label="Campaign or journey"><SelectValue placeholder="Choose a campaign or journey" /></SelectTrigger>
                        <SelectContent>
                            {campaigns.map((campaign) => <SelectItem key={campaign.id} value={`CAMPAIGN:${campaign.id}`}>Campaign: {campaign.name}</SelectItem>)}
                            {journeys.map((journey) => <SelectItem key={journey.id} value={`JOURNEY:${journey.id}`}>Journey: {journey.name}</SelectItem>)}
                        </SelectContent>
                    </Select>
                </CardHeader>
                <CardContent>
                    {roiState === "idle" ? (
                        <p className="text-sm text-muted-foreground">Create a campaign or journey to see its return on spend.</p>
                    ) : roiState === "error" ? (
                        <ErrorState variant="inline" description="The return on spend couldn't be worked out." onRetry={() => loadRoi(activeScope)} />
                    ) : roiState === "loading" || !roi ? (
                        <p role="status" className="text-sm text-muted-foreground">Loading…</p>
                    ) : (
                        <div className="space-y-2">
                            <div className="grid grid-cols-2 gap-3 @min-[900px]/marketing:grid-cols-4">
                                {stat("Actual spend", formatMoney(roi.actualSpend))}
                                {stat("Planned budget", formatMoney(roi.plannedBudget))}
                                {roi.scopeType === "CAMPAIGN" ? <>
                                    {stat("Messages sent", formatCount(roi.sent), roi.failed ? `${formatCount(roi.failed)} failed` : undefined)}
                                    {stat("Cost per message sent", roi.costPerSend === null ? "—" : formatMoney(roi.costPerSend))}
                                </> : <>
                                    {stat("Revenue from won opportunities", formatMoney(roi.attributedRevenue ?? 0), `${formatCount(roi.wonOpportunities ?? 0)} won`)}
                                    {stat("Return on spend", roi.roi === null ? "—" : formatPercent(roi.roi), roi.roi === null ? "Needs spend or a budget" : undefined)}
                                </>}
                            </div>
                            <p className="text-xs text-muted-foreground">
                                {roi.scopeType === "CAMPAIGN"
                                    ? "Revenue isn't credited to campaigns yet, because won opportunities aren't linked back to the campaign that reached them. Journeys show revenue."
                                    : "Revenue is the value of won opportunities the journey touched. Message counts aren't tracked per journey."}
                                {" "}Amounts in different currencies are added together as entered.
                            </p>
                        </div>
                    )}
                </CardContent>
            </Card>

            <Card className="rounded-xl">
                <CardHeader className="flex min-w-0 flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                        <CardTitle className="text-base">Costs</CardTitle>
                        <p className="text-sm text-muted-foreground">Budgets and spend for each campaign, journey or channel. To correct a cost, delete it and add it again.</p>
                    </div>
                    <Button size="sm" onClick={openAdd} disabled={entries === null}><Plus className="size-4" />Add cost</Button>
                </CardHeader>
                <CardContent>
                    {failed ? (
                        <ErrorState variant="inline" description="The costs couldn't be loaded." onRetry={load} />
                    ) : entries === null ? (
                        <p role="status" className="text-sm text-muted-foreground">Loading…</p>
                    ) : entries.length === 0 ? (
                        <EmptyState variant="inline" title="No costs yet" description="Add a budget or what you've spent to see the return on it." action={<Button size="sm" variant="outline" onClick={openAdd}><Plus className="size-4" />Add cost</Button>} />
                    ) : (
                        <Table exportName="Marketing costs">
                            <TableHeader><TableRow><TableHead>For</TableHead><TableHead>Type</TableHead><TableHead className="text-right">Amount</TableHead><TableHead>Period</TableHead><TableHead>Notes</TableHead><TableHead>Added</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                            <TableBody>
                                {entries.map((entry) => (
                                    <TableRow key={entry.id}>
                                        <TableCell className="max-w-56 whitespace-normal break-words">{scopeName(entry)}</TableCell>
                                        <TableCell>{COST_TYPES.find((item) => item.value === entry.costType)?.label ?? entry.costType}</TableCell>
                                        <TableCell className="text-right tabular-nums">{formatMoney(entry.amount, { currency: entry.currency })}</TableCell>
                                        <TableCell className="whitespace-nowrap">{period(entry)}</TableCell>
                                        <TableCell className="max-w-56 whitespace-normal break-words text-muted-foreground">{entry.notes || "—"}</TableCell>
                                        <TableCell className="whitespace-nowrap">{formatWorkspaceDateTime(entry.createdAt)}</TableCell>
                                        <TableCell className="text-right">
                                            <Button size="icon-sm" variant="ghost" aria-label={`Delete the ${formatMoney(entry.amount, { currency: entry.currency })} cost for ${scopeName(entry)}`} onClick={() => remove(entry)}><Trash2 className="size-4" /></Button>
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    )}
                </CardContent>
            </Card>

            <StandardDialog
                open={dialogOpen}
                onClose={() => { if (!saving) setDialogOpen(false); }}
                title="Add cost"
                maxWidth="sm"
                actions={<>
                    <Button variant="outline" onClick={() => setDialogOpen(false)} disabled={saving}>Cancel</Button>
                    <Button onClick={save} isLoading={saving}>Add cost</Button>
                </>}
            >
                <form className="space-y-4" noValidate onSubmit={(event) => { event.preventDefault(); save(); }}>
                    <div className="grid gap-3 sm:grid-cols-2">
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="cost-scope-type">For</Label>
                            <Select value={draft.scopeType} onValueChange={(value) => { setDraft({ ...draft, scopeType: value as CostScopeType, scopeId: "" }); setErrors({ ...errors, scopeId: undefined }); }}>
                                <SelectTrigger id="cost-scope-type" className="w-full"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="CAMPAIGN">A campaign</SelectItem>
                                    {journeysEnabled ? <SelectItem value="JOURNEY">A journey</SelectItem> : null}
                                    <SelectItem value="CHANNEL">A whole channel</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                        {draft.scopeType === "CHANNEL" ? (
                            <div className="min-w-0 space-y-1.5">
                                <Label htmlFor="cost-channel">Channel</Label>
                                <Select value={draft.channel} onValueChange={(value) => setDraft({ ...draft, channel: value as Channel })}>
                                    <SelectTrigger id="cost-channel" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent>{CHANNELS.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
                                </Select>
                            </div>
                        ) : (
                            <div className="min-w-0 space-y-1.5">
                                <Label htmlFor="cost-scope">{draft.scopeType === "JOURNEY" ? "Journey" : "Campaign"}</Label>
                                <Select value={draft.scopeId} onValueChange={(value) => { setDraft({ ...draft, scopeId: value }); setErrors({ ...errors, scopeId: undefined }); }}>
                                    <SelectTrigger id="cost-scope" className="w-full" aria-invalid={!!errors.scopeId || undefined} aria-describedby={errors.scopeId ? "cost-scope-error" : undefined}>
                                        <SelectValue placeholder={draft.scopeType === "JOURNEY" ? "Choose a journey" : "Choose a campaign"} />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {(draft.scopeType === "JOURNEY" ? journeys : campaigns).map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                                {errors.scopeId ? <p id="cost-scope-error" className="text-sm text-destructive">{errors.scopeId}</p> : null}
                            </div>
                        )}
                    </div>
                    <div className="grid gap-3 sm:grid-cols-3">
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="cost-type">Type</Label>
                            <Select value={draft.costType} onValueChange={(value) => setDraft({ ...draft, costType: value as CostType })}>
                                <SelectTrigger id="cost-type" className="w-full"><SelectValue /></SelectTrigger>
                                <SelectContent>{COST_TYPES.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
                            </Select>
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="cost-amount">Amount</Label>
                            <Input id="cost-amount" type="number" inputMode="decimal" min={0} step="0.01" value={draft.amount} onChange={(event) => { setDraft({ ...draft, amount: event.target.value }); setErrors({ ...errors, amount: undefined }); }} aria-invalid={!!errors.amount || undefined} aria-describedby={errors.amount ? "cost-amount-error" : undefined} />
                            {errors.amount ? <p id="cost-amount-error" className="text-sm text-destructive">{errors.amount}</p> : null}
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="cost-currency">Currency</Label>
                            <Input id="cost-currency" maxLength={3} className="uppercase" value={draft.currency} onChange={(event) => { setDraft({ ...draft, currency: event.target.value }); setErrors({ ...errors, currency: undefined }); }} aria-invalid={!!errors.currency || undefined} aria-describedby={errors.currency ? "cost-currency-error" : undefined} />
                            {errors.currency ? <p id="cost-currency-error" className="text-sm text-destructive">{errors.currency}</p> : null}
                        </div>
                    </div>
                    <div className="space-y-1.5">
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="min-w-0 space-y-1.5">
                                <Label htmlFor="cost-period-start">From (optional)</Label>
                                <Input id="cost-period-start" type="date" value={draft.periodStart} onChange={(event) => { setDraft({ ...draft, periodStart: event.target.value }); setErrors({ ...errors, period: undefined }); }} aria-invalid={!!errors.period || undefined} aria-describedby={errors.period ? "cost-period-error" : undefined} />
                            </div>
                            <div className="min-w-0 space-y-1.5">
                                <Label htmlFor="cost-period-end">To (optional)</Label>
                                <Input id="cost-period-end" type="date" value={draft.periodEnd} onChange={(event) => { setDraft({ ...draft, periodEnd: event.target.value }); setErrors({ ...errors, period: undefined }); }} aria-invalid={!!errors.period || undefined} aria-describedby={errors.period ? "cost-period-error" : undefined} />
                            </div>
                        </div>
                        {errors.period ? <p id="cost-period-error" className="text-sm text-destructive">{errors.period}</p> : null}
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="cost-notes">Notes (optional)</Label>
                        <Textarea id="cost-notes" rows={2} value={draft.notes} onChange={(event) => setDraft({ ...draft, notes: event.target.value })} />
                    </div>
                </form>
            </StandardDialog>
        </div>
    );
}
