"use client";

import { useState } from "react";
import { toast } from "sonner";
import { FormField } from "@/components/common/form-field";
import { SaveBar } from "@/components/common/save-bar";
import { Section } from "@/components/common/section";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { GST_STATES, REFUND_RULE_LABELS, type PaymentSettings as Values, type RefundRule } from "@/lib/portals/payments";
import { fieldErrors, saidBy } from "../portal-api";
import { listPath, paymentsApi, type SettingsAnswer } from "./payments-api";
import { amountText, changed, checkNumbers, LoadFailed, typedAmount, useAnswer } from "./shared";

const STATES = Object.entries(GST_STATES).sort((a, b) => a[1].localeCompare(b[1]));

/** Who approves refunds, what stands on receipts and tax invoices, and their numbers. */
export function PaymentSettings() {
    const answer = useAnswer<SettingsAnswer>(listPath("settings"));
    if (answer.error) return <LoadFailed answer={answer} />;
    if (!answer.data) return <FormSkeleton />;
    // Saved values are the new starting point: the form is made again with them.
    return <SettingsForm key={JSON.stringify(answer.data.settings)} answer={answer.data} onSaved={answer.load} />;
}
const formOf = ({ refundLimitMinor, address, ...rest }: Values) => ({ ...rest, limit: refundLimitMinor ? amountText(refundLimitMinor) : "", legalName: rest.legalName ?? "", gstin: rest.gstin ?? "", stateCode: rest.stateCode ?? "", receiptNote: rest.receiptNote ?? "", line1: address.line1 ?? "", line2: address.line2 ?? "", city: address.city ?? "", pincode: address.pincode ?? "" });

function SettingsForm({ answer: { settings, canChange, adminCount }, onSaved }: { answer: SettingsAnswer; onSaved: () => unknown }) {
    const [first] = useState(() => formOf(settings)), [form, setForm] = useState(first), [errors, setErrors] = useState<Record<string, string>>({}), [saving, setSaving] = useState(false), set = (change: Partial<typeof form>) => setForm((old) => ({ ...old, ...change }));
    const save = async () => {
        setSaving(true); setErrors({});
        try {
            const { limit, line1, line2, city, pincode, ...rest } = form, refundLimitMinor = rest.refundRule === "LIMIT" ? typedAmount(limit) : settings.refundLimitMinor;
            checkNumbers({ refundLimitMinor }, ["refundLimitMinor"]);
            await paymentsApi.saveSettings({ ...rest, refundLimitMinor: refundLimitMinor ?? 0, legalName: rest.legalName || null, gstin: rest.gstin || null, stateCode: rest.stateCode || null, receiptNote: rest.receiptNote || null, address: { line1: line1 || null, line2: line2 || null, city: city || null, pincode: pincode || null } });
            toast.success("Payment settings saved");
            await onSaved();
        } catch (error) { setErrors(fieldErrors(error)); toast.error(saidBy(error)); } finally { setSaving(false); }
    };
    const box = (key: "legalName" | "line1" | "line2" | "city" | "pincode" | "receiptPrefix" | "invoicePrefix" | "creditPrefix" | "refundPrefix", label: string, error = errors[key], className = "w-full") => <FormField id={`pay-${key}`} label={label} error={error}><Input value={form[key]} disabled={!canChange} className={className} onChange={(event) => set({ [key]: event.target.value })} /></FormField>;
    const needsTwo = form.refundRule !== "ADMINS" && adminCount < 2;
    return (
        <div className="min-w-0">
            {canChange ? null : <p className="pb-2 text-sm text-muted-foreground">Only a workspace admin can change these.</p>}
            <Section layout="split" title="Refunds" description="Who may give money back.">
                <SelectField id="pay-rule" label="Who approves" className="max-w-md" disabled={!canChange} value={form.refundRule} onValueChange={(value) => set({ refundRule: value as RefundRule })} help="Whoever asks for a refund never approves it, unless an admin may decide alone.">{Object.entries(REFUND_RULE_LABELS).map(([rule, label]) => <SelectItem key={rule} value={rule}>{label}</SelectItem>)}</SelectField>
                {form.refundRule === "LIMIT" ? <FormField id="pay-limit" label="Limit (INR)" error={errors.refundLimitMinor} help="All refunds of one payment count together. Other currencies always need a second person."><Input inputMode="decimal" className="w-32" disabled={!canChange} value={form.limit} onChange={(event) => set({ limit: event.target.value })} /></FormField> : null}
                {needsTwo ? <p className="text-sm text-status-warning-foreground" role="status">This workspace has only {adminCount === 1 ? "one admin" : "no admin"}. A refund an admin asks for needs another admin to approve it.</p> : null}
            </Section>
            <Section layout="split" title="On receipts and tax invoices" description="Needed for fees with GST. Receipts without GST use it too.">
                <div className="grid max-w-2xl gap-3 sm:grid-cols-2">
                    {box("legalName", "Legal name")}
                    <FormField id="pay-gstin" label="GSTIN" error={errors.gstin}><Input value={form.gstin} maxLength={15} disabled={!canChange} onChange={(event) => { const gstin = event.target.value.toUpperCase().trim(); set({ gstin, ...(gstin.length === 15 && GST_STATES[gstin.slice(0, 2)] ? { stateCode: gstin.slice(0, 2) } : {}) }); }} /></FormField>
                    {box("line1", "Address", errors["address.line1"])}{box("line2", "Address, second line", errors["address.line2"])}{box("city", "City", errors["address.city"])}{box("pincode", "PIN code", errors["address.pincode"], "w-32")}
                    <SelectField id="pay-state" label="State" disabled={!canChange} value={form.stateCode || undefined} onValueChange={(stateCode) => set({ stateCode })} placeholder="Choose" error={errors.stateCode} help="It decides between CGST with SGST and IGST.">{STATES.map(([code, state]) => <SelectItem key={code} value={code}>{state}</SelectItem>)}</SelectField>
                </div>
                <FormField id="pay-note" label="Line at the bottom" error={errors.receiptNote} help="For example how to reach you."><Input className="max-w-2xl" value={form.receiptNote} maxLength={500} disabled={!canChange} onChange={(event) => set({ receiptNote: event.target.value })} /></FormField>
            </Section>
            <Section layout="split" title="Numbers" description="Each kind counts by itself and starts again on 1 April, for example INV/26-27/00001.">
                <div className="grid max-w-2xl grid-cols-2 gap-3 sm:grid-cols-4">{box("receiptPrefix", "Receipts")}{box("invoicePrefix", "Tax invoices")}{box("creditPrefix", "Credit notes")}{box("refundPrefix", "Refund notes")}</div>
            </Section>
            <SaveBar dirty={canChange && changed(form, first)} saving={saving} onSave={() => void save()} onDiscard={() => { setForm(first); setErrors({}); }} />
        </div>
    );
}
