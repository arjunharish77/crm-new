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
import { SelectItem } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { FEE_CURRENCIES, FEE_KIND_LABELS, FEE_KINDS, FEE_ORDER_LABELS, FEE_ORDERS, feeOrder, formatMoney, ofOrder, type FeeInput, type FeeOrder, type Subjects } from "@/lib/portals/payments";
import { listPath, paymentsApi, type Fee, type FeesAnswer, type PaymentChoices } from "./payments-api";
import { packOf } from "@/lib/portals/packs";
import { amountText, changed, checkNumbers, FormWindow, LoadFailed, SwitchRow, typedAmount, typedNumber, useAnswer, useDoing } from "./shared";

/** What a portal asks money for. A change is for whoever starts from now on; what somebody owes already stays as it is. */
export function FeesTab({ portalId }: { portalId: string | null }) {
    const answer = useAnswer<FeesAnswer>(listPath("fees", { portalId })), choices = useAnswer<PaymentChoices>(listPath("choices")), { run } = useDoing(), confirm = useConfirm(), [editing, setEditing] = useState<Fee | "new" | null>(null), data = answer.data;
    const remove = async (fee: Fee) => {
        const used = fee.usedBy > 0;
        if (await confirm({ title: used ? `Switch "${fee.name}" off?` : `Delete "${fee.name}"?`, description: used ? `${fee.usedBy} ${fee.usedBy === 1 ? "person has" : "people have"} this fee. It stays for them, and nobody new gets it.` : undefined, confirmLabel: used ? "Switch off" : "Delete fee", destructive: true }))
            await run(fee.id, async () => { const { deleted } = await paymentsApi.deleteFee(fee.id); toast.success(deleted ? "Fee deleted" : "Fee switched off"); }, null, answer.load);
    };
    const add = data?.canChange ? <Button size="sm" onClick={() => setEditing("new")}><Plus className="size-4" />Add fee</Button> : null;
    return (
        <>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2"><p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">What people have to pay, and when. A change counts for whoever starts after it.</p>{data?.fees.length ? add : null}</div>
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={4} columns={5} hasToolbar={false} /> : (
                <div className="overflow-hidden rounded-lg border bg-card">
                    {data.fees.length ? (
                        <Table exportName="Portal fees" data-phone-cards>
                            <TableHeader><TableRow><TableHead>Fee</TableHead><TableHead>When</TableHead><TableHead>For</TableHead><TableHead>State</TableHead><TableHead className="text-right">Amount</TableHead><TableHead className="w-0"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                            <TableBody>{data.fees.map((fee) => (
                                <TableRow key={fee.id}>
                                    <TableCell><span className="block max-w-64"><span className="block truncate font-medium" title={fee.name}>{fee.name}</span><span className="block truncate text-xs text-muted-foreground">{FEE_KIND_LABELS[fee.kind]}{fee.instalments.length ? `, ${fee.instalments.length} parts` : ""}{fee.gstOn ? `, GST ${fee.gstRateBp / 100}%` : ""}</span></span></TableCell>
                                    <TableCell>{FEE_ORDER_LABELS[feeOrder(fee)]}</TableCell>
                                    <TableCell><span className="block max-w-56 truncate" title={whom(fee.subjects, choices.data)}>{fee.portalId ? fee.portalName ?? "One portal" : "All portals"}{whom(fee.subjects, choices.data)}</span></TableCell>
                                    <TableCell><StatusBadge tone={fee.isActive ? "success" : "neutral"}>{fee.isActive ? "On" : "Off"}</StatusBadge></TableCell>
                                    <TableCell className="whitespace-nowrap text-right tabular-nums">{formatMoney(fee.amountMinor, fee.currency)}</TableCell>
                                    <TableCell>{data.canChange ? <div className="flex justify-end gap-1"><IconButton label={`Edit ${fee.name}`} onClick={() => setEditing(fee)}><Pencil className="size-4" /></IconButton><IconButton label={`Delete ${fee.name}`} className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => void remove(fee)}><Trash2 className="size-4" /></IconButton></div> : null}</TableCell>
                                </TableRow>
                            ))}</TableBody>
                        </Table>
                    ) : <EmptyState variant="inline" title="No fees yet" action={add} />}
                </div>
            )}
            {editing && data ? <FeeWindow fee={editing === "new" ? null : editing} portalId={portalId} gstReady={data.gstReady} choices={choices.data} next={data.fees.length} onClose={() => setEditing(null)} onSaved={answer.load} /> : null}
        </>
    );
}
/** ", 2 programmes" beside the portal's name. */
export function whom(subjects: Subjects, choices: PaymentChoices | null): string {
    const names = (ids: string[] | undefined, list: Array<{ id: string; name: string }> | undefined, word: string) => (!ids?.length ? "" : ids.length === 1 ? `, ${list?.find((entry) => entry.id === ids[0])?.name ?? `1 ${word}`}` : `, ${ids.length} ${word}s`);
    return names(subjects.programId, choices?.programmes, "programme") + names(subjects.opportunityTypeId, choices?.opportunityTypes, "kind of request").replace("kind of requests", "kinds of request");
}

/** Which portal and which programmes or kinds of request. Shown only where the workspace has them. */
export function ForWhom({ portalId, subjects, choices, onChange }: { portalId: string | null; subjects: Subjects; choices: PaymentChoices | null; onChange: (change: { portalId?: string | null; subjects?: Subjects }) => void }) {
    const pick = (key: string, ids: string[]) => { const { [key]: _old, ...rest } = subjects; onChange({ subjects: ids.length ? { ...rest, [key]: ids } : rest }); };
    const list = (key: string, label: string, empty: string, options: PaymentChoices["programmes"] | undefined) => (options?.length || subjects[key]?.length
        ? <div className="space-y-1"><Label>{label}</Label><ChoiceList label={label} placeholder={empty} value={subjects[key] ?? []} onChange={(ids) => pick(key, ids)} options={(options ?? []).map((entry) => ({ id: entry.id, label: entry.group ? `${entry.name} (${entry.group})` : entry.name }))} /></div> : null);
    const pack = choices?.portals.find((portal) => portal.id === portalId)?.packKey, fits = (key: string) => !pack || packOf(pack).feeSubject === key || !!subjects[key]?.length;
    return (
        <>
            <SelectField id="for-portal" label="Portal" value={portalId ?? "ALL"} onValueChange={(value) => onChange({ portalId: value === "ALL" ? null : value })}><SelectItem value="ALL">All portals</SelectItem>{(choices?.portals ?? []).map((portal) => <SelectItem key={portal.id} value={portal.id}>{portal.name}</SelectItem>)}{portalId && !choices?.portals.some((portal) => portal.id === portalId) ? <SelectItem value={portalId}>This portal</SelectItem> : null}</SelectField>
            {fits("programId") ? list("programId", "Only for these programmes", "All programmes", choices?.programmes) : null}
            {fits("opportunityTypeId") ? list("opportunityTypeId", "Only for these kinds of request", "All kinds", choices?.opportunityTypes) : null}
        </>
    );
}

type Part = { name: string; amount: string; days: string };
const formOf = (fee: Fee | null, portalId: string | null, next: number) => ({
    portalId: fee ? fee.portalId : portalId, kind: fee?.kind ?? ("APPLICATION" as FeeInput["kind"]), name: fee?.name ?? "", description: fee?.description ?? "", amount: amountText(fee?.amountMinor), currency: fee?.currency ?? ("INR" as FeeInput["currency"]), dueWhen: fee?.dueWhen ?? ("BEFORE_SUBMIT" as FeeInput["dueWhen"]), dueStageId: fee?.dueStageId ?? "", dueDays: String(fee?.dueDays ?? 0),
    neededToSubmit: fee?.neededToSubmit ?? true, holdStageId: fee?.holdStageId ?? "", parts: (fee?.instalments ?? []).map((part): Part => ({ name: part.name, amount: amountText(part.amountMinor), days: String(part.dueDays) })), subjects: (fee?.subjects ?? {}) as Subjects,
    gstOn: fee?.gstOn ?? false, gstRate: fee?.gstRateBp ? String(fee.gstRateBp / 100) : "18", sac: fee?.sac ?? "", priceIncludesTax: fee?.priceIncludesTax ?? false, position: fee?.position ?? next, isActive: fee?.isActive ?? true,
});
export function FeeWindow({ fee, portalId, gstReady, choices, next, onClose, onSaved }: { fee: Fee | null; portalId: string | null; gstReady: boolean; choices: PaymentChoices | null; next: number; onClose: () => void; onSaved: () => unknown }) {
    const [first] = useState(() => formOf(fee, portalId, next)), [form, setForm] = useState(first), set = (change: Partial<typeof form>) => setForm((old) => ({ ...old, ...change }));
    const order = feeOrder(form), early = form.dueWhen === "BEFORE_START" || form.dueWhen === "BEFORE_SUBMIT";
    const setPart = (index: number, change: Partial<Part>) => set({ parts: form.parts.map((part, at) => (at === index ? { ...part, ...change } : part)) });
    // The stages of what the fee is for; of everything when it is for everything. A stage picked earlier always stays in the list.
    const groups = [["programId", choices?.programmes], ["opportunityTypeId", choices?.opportunityTypes]] as const, pack = choices?.portals.find((portal) => portal.id === form.portalId)?.packKey, chosen = groups.some(([key]) => form.subjects[key]?.length);
    const stages = groups.filter(([key]) => !pack || packOf(pack).feeSubject === key || !!form.subjects[key]?.length).flatMap(([key, list]) => (list ?? []).filter((entry) => !chosen || form.subjects[key]?.includes(entry.id)).flatMap((entry) => entry.stages.map((stage) => ({ id: stage.id, name: `${stage.name} (${entry.name})` })))).filter((stage, index, all) => all.findIndex((other) => other.id === stage.id) === index);
    const stageItems = (value: string) => <>{stages.map((stage) => <SelectItem key={stage.id} value={stage.id}>{stage.name}</SelectItem>)}{value && !stages.some((stage) => stage.id === value) ? <SelectItem value={value}>The stage chosen earlier</SelectItem> : null}</>;
    const save = async () => {
        const amountMinor = typedAmount(form.amount), dueDays = typedNumber(form.dueDays) ?? 0, rate = typedNumber(form.gstRate), parts = form.parts.map((part) => ({ name: part.name, amountMinor: typedAmount(part.amount), dueDays: typedNumber(part.days) ?? 0 }));
        checkNumbers({ amountMinor, dueDays, ...(form.gstOn ? { gstRateBp: rate } : {}), ...Object.fromEntries(parts.flatMap((part, index) => [[`instalments.${index}.amountMinor`, part.amountMinor], [`instalments.${index}.dueDays`, part.dueDays]])) }, ["amountMinor", "gstRateBp", ...parts.map((_, index) => `instalments.${index}.amountMinor`)]);
        await paymentsApi.saveFee(fee?.id ?? null, {
            portalId: form.portalId, kind: form.kind, name: form.name, description: form.description || null, amountMinor: amountMinor!, currency: form.currency, dueWhen: form.dueWhen, dueStageId: form.dueWhen === "AT_STAGE" ? form.dueStageId || null : null, dueDays: parts.length || early ? 0 : dueDays, neededToSubmit: early && form.neededToSubmit, holdStageId: form.holdStageId || null,
            instalments: parts.map((part) => ({ ...part, amountMinor: part.amountMinor! })), subjects: form.subjects, gstOn: form.gstOn, gstRateBp: form.gstOn ? Math.round(rate! * 100) : 0, sac: form.gstOn ? form.sac || null : null, priceIncludesTax: form.gstOn && form.priceIncludesTax, position: form.position, isActive: form.isActive,
        });
        toast.success(fee ? "Fee saved" : "Fee added"); void onSaved();
    };
    return (
        <FormWindow title={fee ? "Edit fee" : "Add fee"} saveLabel={fee ? "Save changes" : "Add fee"} maxWidth="md" dirty={changed(form, first)} onClose={onClose} save={save}>
            {(errors) => (
                <div className="grid gap-x-5 gap-y-3 md:grid-cols-2">
                    <div className="min-w-0 space-y-3">
                        <FormField id="fee-name" label="Name" required error={errors.name}><Input value={form.name} maxLength={120} onChange={(event) => set({ name: event.target.value })} /></FormField>
                        <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
                            <FormField id="fee-amount" label="Amount" required error={errors.amountMinor}><Input inputMode="decimal" value={form.amount} onChange={(event) => set({ amount: event.target.value })} /></FormField>
                            <SelectField id="fee-currency" label="Currency" value={form.currency} onValueChange={(value) => set({ currency: value as FeeInput["currency"] })} error={errors.currency}>{FEE_CURRENCIES.map((code) => <SelectItem key={code} value={code}>{code}</SelectItem>)}</SelectField>
                        </div>
                        <SelectField id="fee-kind" label="Kind" value={form.kind} onValueChange={(value) => set({ kind: value as FeeInput["kind"] })}>{FEE_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{FEE_KIND_LABELS[kind]}</SelectItem>)}</SelectField>
                        <FormField id="fee-description" label="What it covers" error={errors.description} help="People read it beside the fee."><Input value={form.description} maxLength={1000} onChange={(event) => set({ description: event.target.value })} /></FormField>
                        <ForWhom portalId={form.portalId} subjects={form.subjects} choices={choices} onChange={set} />
                    </div>
                    <div className="min-w-0 space-y-3">
                        <SelectField id="fee-when" label="When it is due" value={order} onValueChange={(value) => set(ofOrder(value as FeeOrder))} error={errors.dueWhen ?? errors.neededToSubmit} help={order === "BEFORE_START" ? "The form stays closed until this is paid. The programme or intake is still chosen first." : order === "NEEDED" ? "They can pay at any time while they fill in. A complete form can also be sent in by itself once this is paid." : undefined}>{FEE_ORDERS.map((entry) => <SelectItem key={entry} value={entry}>{FEE_ORDER_LABELS[entry]}</SelectItem>)}</SelectField>
                        {form.dueWhen === "AT_STAGE" ? <SelectField id="fee-stage" label="Stage" required value={form.dueStageId || undefined} onValueChange={(value) => set({ dueStageId: value })} placeholder="Choose" error={errors.dueStageId}>{stageItems(form.dueStageId)}</SelectField> : null}
                        {!early && !form.parts.length ? <FormField id="fee-days" label="Days to pay" error={errors.dueDays} help="0: at once."><Input inputMode="numeric" className="w-24" value={form.dueDays} onChange={(event) => set({ dueDays: event.target.value })} /></FormField> : null}
                        <SelectField id="fee-hold" label="Needed to reach a stage" value={form.holdStageId || "NONE"} onValueChange={(value) => set({ holdStageId: value === "NONE" ? "" : value })} help="The record isn't moved to this stage before the fee is paid."><SelectItem value="NONE">No</SelectItem>{stageItems(form.holdStageId)}</SelectField>
                        <SwitchRow id="fee-parts" label="Pay in instalments" checked={form.parts.length > 0} error={errors.instalments} onChange={(on) => set({ parts: on ? [{ name: "First", amount: "", days: "0" }, { name: "Second", amount: "", days: "30" }] : [] })} />
                        {form.parts.length ? (
                            <div className="space-y-2">
                                <div className="grid grid-cols-[minmax(0,1fr)_6.5rem_4.5rem_2rem] gap-2 text-xs text-muted-foreground"><span>Name</span><span>Amount</span><span>After days</span><span /></div>
                                {form.parts.map((part, index) => { const at = `instalments.${index}`, problem = errors[`${at}.name`] ?? errors[`${at}.amountMinor`] ?? errors[`${at}.dueDays`]; return (
                                    <div key={index}><div className="grid grid-cols-[minmax(0,1fr)_6.5rem_4.5rem_2rem] items-center gap-2">
                                        <Input aria-label={`Instalment ${index + 1}: name`} value={part.name} maxLength={60} aria-invalid={!!errors[`${at}.name`] || undefined} onChange={(event) => setPart(index, { name: event.target.value })} /><Input aria-label={`Instalment ${index + 1}: amount`} inputMode="decimal" value={part.amount} aria-invalid={!!errors[`${at}.amountMinor`] || undefined} onChange={(event) => setPart(index, { amount: event.target.value })} />
                                        <Input aria-label={`Instalment ${index + 1}: days after the fee is due`} inputMode="numeric" value={part.days} aria-invalid={!!errors[`${at}.dueDays`] || undefined} onChange={(event) => setPart(index, { days: event.target.value })} /><IconButton label={`Remove instalment ${index + 1}`} disabled={form.parts.length <= 2} onClick={() => set({ parts: form.parts.filter((_, other) => other !== index) })}><Trash2 className="size-4" /></IconButton>
                                    </div>{problem ? <p className="text-xs text-destructive">{problem}</p> : null}</div>
                                ); })}
                                <Button type="button" size="xs" variant="ghost" disabled={form.parts.length >= 24} onClick={() => set({ parts: [...form.parts, { name: `Part ${form.parts.length + 1}`, amount: "", days: String((Number(form.parts.at(-1)?.days) || 0) + 30) }] })}><Plus className="size-3" />Add instalment</Button>
                            </div>
                        ) : null}
                        <SwitchRow id="fee-gst" label="GST" checked={form.gstOn} disabled={!gstReady && !form.gstOn} error={errors.gstOn} help={gstReady ? undefined : "Fill in the GST details under Settings, Portal payments first."} onChange={(gstOn) => set({ gstOn })} />
                        {form.gstOn ? <>
                            <div className="grid grid-cols-2 gap-3"><FormField id="fee-rate" label="Rate (%)" required error={errors.gstRateBp}><Input inputMode="decimal" value={form.gstRate} onChange={(event) => set({ gstRate: event.target.value })} /></FormField><FormField id="fee-sac" label="SAC" required error={errors.sac}><Input inputMode="numeric" value={form.sac} maxLength={8} onChange={(event) => set({ sac: event.target.value.trim() })} /></FormField></div>
                            <SwitchRow id="fee-inclusive" label="The amount already includes GST" checked={form.priceIncludesTax} onChange={(priceIncludesTax) => set({ priceIncludesTax })} />
                        </> : null}
                        <SwitchRow id="fee-active" label="In use" checked={form.isActive} onChange={(isActive) => set({ isActive })} />
                    </div>
                </div>
            )}
        </FormWindow>
    );
}
