"use client";

import { useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { FormField } from "@/components/common/form-field";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { ChoiceList } from "@/components/targets/choice-list";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { SelectItem } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { DISCOUNT_KIND_LABELS, DISCOUNT_KINDS, formatMoney, type DiscountInput, type Subjects } from "@/lib/portals/payments";
import { ForWhom, whom } from "./fees-tab";
import { listPath, paymentsApi, type Discount, type DiscountsAnswer, type FeesAnswer, type PaymentChoices } from "./payments-api";
import { amountText, changed, checkNumbers, dayText, FormWindow, LoadFailed, SwitchRow, typedAmount, typedNumber, useAnswer, useDoing } from "./shared";

/** Discounts staff give or that apply by themselves, scholarships, and vouchers people type in. */
export function DiscountsTab({ portalId }: { portalId: string | null }) {
    const answer = useAnswer<DiscountsAnswer>(listPath("discounts", { portalId })), choices = useAnswer<PaymentChoices>(listPath("choices")), { run } = useDoing(), confirm = useConfirm(), [editing, setEditing] = useState<Discount | "new" | null>(null), data = answer.data;
    const remove = async (entry: Discount) => {
        const used = entry.uses > 0;
        if (await confirm({ title: used ? `Switch "${entry.name}" off?` : `Delete "${entry.name}"?`, description: used ? "It was used. Whoever has it keeps it, and nobody new gets it." : undefined, confirmLabel: used ? "Switch off" : "Delete", destructive: true }))
            await run(entry.id, async () => { const { deleted } = await paymentsApi.deleteDiscount(entry.id); toast.success(deleted ? "Deleted" : "Switched off"); }, null, answer.load);
    };
    const add = data?.canChange ? <Button size="sm" onClick={() => setEditing("new")}><Plus className="size-4" />Add discount</Button> : null;
    return (
        <>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2"><p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">A discount is given by your team or by itself. A voucher is a code people type in when they pay.</p>{data?.discounts.length ? add : null}</div>
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={4} columns={5} hasToolbar={false} /> : (
                <div className="overflow-hidden rounded-lg border bg-card">
                    {data.discounts.length ? (
                        <Table exportName="Portal discounts" data-phone-cards>
                            <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Takes off</TableHead><TableHead>For</TableHead><TableHead>Valid</TableHead><TableHead className="text-right">Used</TableHead><TableHead>State</TableHead><TableHead className="w-0"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                            <TableBody>{data.discounts.map((entry) => (
                                <TableRow key={entry.id}>
                                    <TableCell><span className="block max-w-56"><span className="block truncate font-medium" title={entry.name}>{entry.name}</span><span className="block truncate text-xs text-muted-foreground">{DISCOUNT_KIND_LABELS[entry.kind]}{entry.code ? `: ${entry.code}` : entry.isAutomatic ? ", by itself" : ""}</span></span></TableCell>
                                    <TableCell className="whitespace-nowrap">{entry.percentBp ? `${entry.percentBp / 100}%${entry.maxAmountMinor ? `, at most ${formatMoney(entry.maxAmountMinor, entry.currency)}` : ""}` : formatMoney(entry.amountMinor ?? 0, entry.currency)}</TableCell>
                                    <TableCell><span className="block max-w-56 truncate">{entry.portalId ? entry.portalName ?? "One portal" : "All portals"}{whom(entry.subjects, choices.data)}</span></TableCell>
                                    <TableCell className="whitespace-nowrap">{entry.validFrom || entry.validTo ? `${entry.validFrom ? `From ${dayText(entry.validFrom)}` : ""}${entry.validTo ? `${entry.validFrom ? " to " : "Until "}${dayText(entry.validTo)}` : ""}` : "Always"}</TableCell>
                                    <TableCell className="whitespace-nowrap text-right tabular-nums">{entry.uses}{entry.maxUses ? ` of ${entry.maxUses}` : ""}</TableCell>
                                    <TableCell><StatusBadge tone={entry.isActive ? "success" : "neutral"}>{entry.isActive ? "On" : "Off"}</StatusBadge></TableCell>
                                    <TableCell>{data.canChange ? <div className="flex justify-end gap-1"><IconButton label={`Edit ${entry.name}`} onClick={() => setEditing(entry)}><Pencil className="size-4" /></IconButton><IconButton label={`Delete ${entry.name}`} className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => void remove(entry)}><Trash2 className="size-4" /></IconButton></div> : null}</TableCell>
                                </TableRow>
                            ))}</TableBody>
                        </Table>
                    ) : <EmptyState variant="inline" title="No discounts or vouchers yet" action={add} />}
                </div>
            )}
            {editing ? <DiscountForm entry={editing === "new" ? null : editing} portalId={portalId} choices={choices.data} onClose={() => setEditing(null)} onSaved={answer.load} /> : null}
        </>
    );
}

const formOf = (entry: Discount | null, portalId: string | null) => ({
    portalId: entry ? entry.portalId : portalId, kind: entry?.kind ?? ("DISCOUNT" as DiscountInput["kind"]), name: entry?.name ?? "", code: entry?.code ?? "", isAutomatic: entry?.isAutomatic ?? false, by: entry?.amountMinor ? "amount" as const : "percent" as "amount" | "percent", percent: entry?.percentBp ? String(entry.percentBp / 100) : "", amount: amountText(entry?.amountMinor), most: amountText(entry?.maxAmountMinor),
    currency: entry?.currency ?? ("INR" as DiscountInput["currency"]), validFrom: entry?.validFrom ?? "", validTo: entry?.validTo ?? "", maxUses: String(entry?.maxUses ?? ""), maxUsesPerPerson: String(entry?.maxUsesPerPerson ?? ""), feeIds: entry?.feeIds ?? [], subjects: (entry?.subjects ?? {}) as Subjects, isActive: entry?.isActive ?? true,
});
export function DiscountForm({ entry, portalId, choices, onClose, onSaved }: { entry: Discount | null; portalId: string | null; choices: PaymentChoices | null; onClose: () => void; onSaved: () => unknown }) {
    const [first] = useState(() => formOf(entry, portalId)), [form, setForm] = useState(first), set = (change: Partial<typeof form>) => setForm((old) => ({ ...old, ...change })), fees = useAnswer<FeesAnswer>(listPath("fees", { portalId: form.portalId })), voucher = form.kind === "VOUCHER";
    const save = async () => {
        const byPercent = form.by === "percent", percent = typedNumber(form.percent), amountMinor = typedAmount(form.amount), maxAmountMinor = typedAmount(form.most), maxUses = typedNumber(form.maxUses), maxUsesPerPerson = typedNumber(form.maxUsesPerPerson);
        checkNumbers({ ...(byPercent ? { percentBp: percent, maxAmountMinor } : { amountMinor }), maxUses, maxUsesPerPerson }, ["percentBp", "amountMinor"]);
        await paymentsApi.saveDiscount(entry?.id ?? null, {
            portalId: form.portalId, kind: form.kind, name: form.name, code: voucher ? form.code || null : null, isAutomatic: !voucher && form.isAutomatic, percentBp: byPercent ? Math.round(percent! * 100) : null, amountMinor: byPercent ? null : amountMinor, currency: form.currency, maxAmountMinor: byPercent ? maxAmountMinor : null,
            validFrom: form.validFrom || null, validTo: form.validTo || null, maxUses, maxUsesPerPerson, feeIds: form.feeIds, subjects: form.subjects, isActive: form.isActive,
        });
        toast.success(entry ? "Discount saved" : "Discount added"); void onSaved();
    };
    return (
        <FormWindow title={entry ? "Edit discount" : "Add discount"} saveLabel={entry ? "Save changes" : "Add discount"} maxWidth="md" dirty={changed(form, first)} onClose={onClose} save={save}>
            {(errors) => (
                <div className="grid gap-x-5 gap-y-3 md:grid-cols-2">
                    <div className="min-w-0 space-y-3">
                        <SelectField id="discount-kind" label="Kind" value={form.kind} onValueChange={(value) => set({ kind: value as DiscountInput["kind"] })}>{DISCOUNT_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{DISCOUNT_KIND_LABELS[kind]}</SelectItem>)}</SelectField>
                        <FormField id="discount-name" label="Name" required error={errors.name} help="People read it beside what is taken off."><Input value={form.name} maxLength={120} onChange={(event) => set({ name: event.target.value })} /></FormField>
                        {voucher ? <FormField id="discount-code" label="Code" required error={errors.code} help="Capital or small letters are the same."><Input value={form.code} maxLength={40} autoCapitalize="characters" autoComplete="off" onChange={(event) => set({ code: event.target.value.toUpperCase() })} /></FormField>
                            : <SwitchRow id="discount-automatic" label="Given by itself" help="To everybody the choices here fit. Otherwise your team gives it, one fee at a time." checked={form.isAutomatic} error={errors.isAutomatic} onChange={(isAutomatic) => set({ isAutomatic })} />}
                        <div className="space-y-1"><Label>Takes off</Label><Segmented label="Takes off" value={form.by} onChange={(by) => set({ by })} options={[{ value: "percent", label: "A percentage" }, { value: "amount", label: "An amount" }]} /></div>
                        {form.by === "percent" ? <div className="grid grid-cols-2 gap-3"><FormField id="discount-percent" label="Percentage (%)" required error={errors.percentBp}><Input inputMode="decimal" value={form.percent} onChange={(event) => set({ percent: event.target.value })} /></FormField><FormField id="discount-most" label={`At most (${form.currency})`} error={errors.maxAmountMinor} help="Empty: no limit."><Input inputMode="decimal" value={form.most} onChange={(event) => set({ most: event.target.value })} /></FormField></div>
                            : <FormField id="discount-amount" label={`Amount (${form.currency})`} required error={errors.amountMinor ?? errors.percentBp}><Input inputMode="decimal" className="w-40" value={form.amount} onChange={(event) => set({ amount: event.target.value })} /></FormField>}
                    </div>
                    <div className="min-w-0 space-y-3">
                        <ForWhom portalId={form.portalId} subjects={form.subjects} choices={choices} onChange={set} />
                        <div className="space-y-1"><Label>Only for these fees</Label><ChoiceList label="Only for these fees" placeholder="All fees" value={form.feeIds} onChange={(feeIds) => set({ feeIds })} options={(fees.data?.fees ?? []).map((fee) => ({ id: fee.id, label: fee.name }))} />{errors.feeIds ? <p className="text-xs text-destructive">{errors.feeIds}</p> : null}</div>
                        <div className="grid grid-cols-2 gap-3"><FormField id="discount-from" label="First day" error={errors.validFrom}><Input type="date" value={form.validFrom} onChange={(event) => set({ validFrom: event.target.value })} /></FormField><FormField id="discount-to" label="Last day" error={errors.validTo}><Input type="date" value={form.validTo} onChange={(event) => set({ validTo: event.target.value })} /></FormField></div>
                        <div className="grid grid-cols-2 gap-3"><FormField id="discount-uses" label="Times in all" error={errors.maxUses} help="Empty: no limit."><Input inputMode="numeric" value={form.maxUses} onChange={(event) => set({ maxUses: event.target.value })} /></FormField><FormField id="discount-person" label="Times per person" error={errors.maxUsesPerPerson}><Input inputMode="numeric" value={form.maxUsesPerPerson} onChange={(event) => set({ maxUsesPerPerson: event.target.value })} /></FormField></div>
                        <SwitchRow id="discount-active" label="In use" checked={form.isActive} onChange={(isActive) => set({ isActive })} />
                    </div>
                </div>
            )}
        </FormWindow>
    );
}
