"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { FormField } from "@/components/common/form-field";
import { DescriptionList } from "@/components/common/section";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatMoney, GATEWAY_LABELS, GST_STATES, METHOD_LABELS, PAYMENT_STATUS_LABELS, PROBLEM_LABELS, REFUND_STATUS_LABELS } from "@/lib/portals/payments";
import { listPath, paymentsApi, receiptHref, type PaymentHistory, type Receipt, type Refund } from "./payments-api";
import { amountText, changed as differs, checkNumbers, FormWindow, Line, LoadFailed, Part, requestKey, typedAmount, useAnswer, useDoing } from "./shared";

const RECEIPTS: Record<string, string> = { RECEIPT: "Receipt", TAX_INVOICE: "Tax invoice", CREDIT_NOTE: "Credit note", REFUND_NOTE: "Refund note" };
export const ReceiptLinks = ({ receipts }: { receipts: Receipt[] }) => <div className="flex flex-wrap gap-x-4 gap-y-1">{receipts.map((receipt) => <a key={receipt.id} href={receiptHref(receipt.id)} target="_blank" rel="noreferrer" className="text-sm text-primary hover:underline">{RECEIPTS[receipt.kind] ?? "Receipt"} {receipt.number}</a>)}</div>;
/** What a gateway's message meant for this payment (the results written down by the server). */
const HEARD: Record<string, string> = {
    COUNTED: "The payment arrived", NOTHING_NEW: "Nothing new", CHECKING: "The bank hasn't decided yet", FAILED: "The payment failed", CLOSED: "The payment page closed", NOTED: "Written down",
    REFUND_PROCESSING: "The refund is on its way", REFUND_DONE: "The refund arrived", REFUND_FAILED: "The refund failed", REFUND_NONE: "No refund known there", REFUND_ELSEWHERE: "Given back at the gateway itself",
};

type Decided = Pick<Refund, "id" | "amountMinor" | "currency" | "method">;
/** Approve or decline, with a reason when it is declined. Shared by the refunds list and a payment's own window. */
export function useRefundDecision(after: () => unknown) {
    const { doing, run } = useDoing(), askText = useAskText(), confirm = useConfirm();
    const approve = async (refund: Decided) => {
        const amount = formatMoney(refund.amountMinor, refund.currency);
        if (await confirm({ title: `Give ${amount} back?`, description: refund.method === "GATEWAY" ? "The gateway sends the money back at once. This can't be undone." : "It is written down as given back. You send the money yourself.", confirmLabel: "Approve refund", destructive: true })) await run(refund.id, () => paymentsApi.decide(refund.id, true, null), "Refund approved", after);
    };
    const decline = async (refund: Decided) => {
        const note = await askText({ title: "Decline this refund?", label: "Why", confirmLabel: "Decline refund", required: true });
        if (note !== null) await run(refund.id, () => paymentsApi.decide(refund.id, false, note), "Refund declined", after);
    };
    const check = (refund: Decided) => run(refund.id, async () => { const { status } = await paymentsApi.checkRefund(refund.id); toast.message(REFUND_STATUS_LABELS[status].label); }, null, after);
    return { doing, approve, decline, check };
}

/** One payment: how it came, what the gateway said, its receipts, and giving it back. */
export function PaymentWindow({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => unknown }) {
    const answer = useAnswer<PaymentHistory>(listPath(`received/${encodeURIComponent(id)}`)), { doing, run } = useDoing(), confirm = useConfirm(), [refunding, setRefunding] = useState(false), data = answer.data, payment = data?.payment;
    const changed = () => { void answer.load(); void onChanged(); }, decision = useRefundDecision(changed);
    const state = payment ? (payment.problem ? { label: "Needs a look", tone: "danger" as const } : PAYMENT_STATUS_LABELS[payment.status]) : null, currency = payment?.receivedCurrency ?? payment?.currency ?? "INR";
    const count = async () => { if (await confirm({ title: "Count this money for the fee?", description: "The fee takes it as paid, and the person gets a receipt.", confirmLabel: "Count it" })) await run("count", () => paymentsApi.count(id), "Counted for the fee", changed); };
    const check = () => run("check", async () => { const { status } = await paymentsApi.check(id); toast.message(PAYMENT_STATUS_LABELS[status].label); }, null, changed);
    return (
        <StandardDialog open onClose={onClose} title={data ? `Payment for ${data.charge.name}` : "Payment"} maxWidth="md" actions={<Button variant="outline" onClick={onClose}>Close</Button>}>
            {answer.error ? <LoadFailed answer={answer} /> : !data || !payment ? <TableSkeleton rows={5} columns={3} hasToolbar={false} /> : (
                <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2"><StatusBadge tone={state!.tone}>{state!.label}</StatusBadge>{payment.isTest ? <StatusBadge tone="warning">Test</StatusBadge> : null}<span className="text-sm tabular-nums">{formatMoney(payment.receivedMinor ?? payment.amountMinor, currency)}{payment.refundedMinor ? `, ${formatMoney(payment.refundedMinor, currency)} given back` : ""}</span></div>
                        <div className="flex flex-wrap gap-2">
                            {payment.provider !== "OFFLINE" ? <Button size="sm" variant="outline" isLoading={doing === "check"} onClick={() => void check()}>Check with the gateway</Button> : null}
                            {data.can.change && payment.status === "REVIEW" && data.charge.openMinor > 0 && currency === data.charge.currency ? <Button size="sm" variant="outline" isLoading={doing === "count"} onClick={() => void count()}>Count it for the fee</Button> : null}
                            {data.can.change && data.refundableMinor > 0 ? <Button size="sm" variant="outline" onClick={() => setRefunding(true)}>Refund</Button> : null}
                        </div>
                    </div>
                    {payment.problem ? <p className="rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{PROBLEM_LABELS[payment.problem] ?? "Something about this payment doesn't fit."}</p> : null}
                    <DescriptionList columns={2} items={[
                        { label: "How", value: [data.connection?.name ?? GATEWAY_LABELS[payment.provider], METHOD_LABELS[payment.method ?? ""]].filter(Boolean).join(", ") }, { label: payment.paidAt ? "Paid" : "Started", value: formatWorkspaceDateTime(payment.paidAt ?? payment.createdAt) },
                        { label: "Our number", value: payment.reference }, ...(payment.gatewayPaymentId ? [{ label: "Gateway's number", value: payment.gatewayPaymentId }] : []), ...(payment.offlineReference ? [{ label: "Cheque or transfer", value: payment.offlineReference }] : []),
                        ...(payment.recordedByName ? [{ label: "Recorded by", value: payment.recordedByName }] : []), ...(payment.failure ? [{ label: "Why it failed", value: payment.failure }] : []), ...(payment.note ? [{ label: "Note", value: payment.note }] : []),
                        ...(payment.payer.name ? [{ label: "Invoice for", value: [payment.payer.name, payment.payer.gstin, payment.payer.state ? GST_STATES[payment.payer.state] : null].filter(Boolean).join(", ") }] : []),
                    ]} />
                    {data.receipts.length ? <Part title="Receipts"><div className="py-2"><ReceiptLinks receipts={data.receipts} /></div></Part> : null}
                    {data.refunds.length ? <Part title="Refunds">{data.refunds.map((refund) => <RefundLine key={refund.id} refund={refund} decision={decision} canChange={data.can.change} />)}</Part> : null}
                    {data.messages.length ? <Part title="What the gateway told us">{data.messages.map((message, index) => <Line key={index} left={HEARD[message.result] ?? "Received"} small={formatWorkspaceDateTime(message.createdAt)} />)}</Part> : null}
                </div>
            )}
            {refunding && payment && data ? <RefundWindow id={id} offline={payment.provider === "OFFLINE"} most={data.refundableMinor} currency={currency} onClose={() => setRefunding(false)} onSaved={changed} /> : null}
        </StandardDialog>
    );
}
function RefundLine({ refund, decision, canChange }: { refund: Refund; decision: ReturnType<typeof useRefundDecision>; canChange: boolean }) {
    const state = REFUND_STATUS_LABELS[refund.status], busy = decision.doing === refund.id;
    const small = [`Asked by ${refund.askedByName ?? "somebody"}, ${formatWorkspaceDateTime(refund.askedAt)}`, refund.decidedByName ? `decided by ${refund.decidedByName}` : "", refund.decisionNote ?? "", refund.failure ?? ""].filter(Boolean).join("; ");
    return (
        <Line left={refund.reason} right={formatMoney(refund.amountMinor, refund.currency)} small={small}>
            <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
            {refund.mayDecide ? <><Button size="xs" variant="outline" isLoading={busy} onClick={() => void decision.approve(refund)}>Approve</Button><Button size="xs" variant="ghost" disabled={busy} onClick={() => void decision.decline(refund)}>Decline</Button></> : null}
            {canChange && (refund.status === "SENDING" || refund.status === "PROCESSING") ? <Button size="xs" variant="ghost" isLoading={busy} onClick={() => void decision.check(refund)}>Check</Button> : null}
        </Line>
    );
}

export function RefundWindow({ id, offline, most, currency, onClose, onSaved }: { id: string; offline: boolean; most: number; currency: string; onClose: () => void; onSaved: () => void }) {
    const [first] = useState({ amount: amountText(most), reason: "", method: offline ? "OFFLINE" : "GATEWAY", reference: "" }), [form, setForm] = useState(first), key = useRef<string | null>(null);
    const set = (change: Partial<typeof form>) => setForm((old) => ({ ...old, ...change }));
    return (
        <FormWindow title="Refund" subtitle={`Up to ${formatMoney(most, currency)}`} saveLabel="Ask for the refund" dirty={differs(form, first)} onClose={onClose} save={async () => {
            const amountMinor = typedAmount(form.amount);
            checkNumbers({ amountMinor }, ["amountMinor"]);
            const { waiting, status } = await paymentsApi.refund(id, { amountMinor: amountMinor!, reason: form.reason, method: form.method as "GATEWAY" | "OFFLINE", offlineReference: form.reference || null, requestKey: (key.current ??= requestKey()) });
            toast.success(waiting ? "Asked. An admin has to approve it." : status === "DONE" ? "Refund recorded" : "Refund started"); onSaved();
        }}>
            {(errors) => <>
                <div className="grid gap-3 sm:grid-cols-2">
                    <FormField id="refund-amount" label={`Amount (${currency})`} required error={errors.amountMinor}><Input inputMode="decimal" value={form.amount} onChange={(event) => set({ amount: event.target.value })} /></FormField>
                    <SelectField id="refund-method" label="How" required value={form.method} onValueChange={(method) => set({ method })} disabled={offline}>{offline ? null : <SelectItem value="GATEWAY">Through the gateway</SelectItem>}<SelectItem value="OFFLINE">Given back another way</SelectItem></SelectField>
                </div>
                {form.method === "OFFLINE" ? <FormField id="refund-reference" label="Number of the transfer" error={errors.offlineReference} help="You send the money yourself; here it is only written down."><Input value={form.reference} maxLength={200} onChange={(event) => set({ reference: event.target.value })} /></FormField> : null}
                <FormField id="refund-reason" label="Why" required error={errors.reason}><Textarea rows={2} value={form.reason} maxLength={1000} onChange={(event) => set({ reason: event.target.value })} /></FormField>
            </>}
        </FormWindow>
    );
}
