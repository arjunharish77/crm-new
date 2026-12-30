"use client";

import { useRef, useState } from "react";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/common/form-field";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { DescriptionList } from "@/components/common/section";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { CHARGE_STATE_LABELS, formatMoney, GATEWAY_LABELS, METHOD_LABELS, OFFLINE_METHODS, PAYMENT_STATUS_LABELS } from "@/lib/portals/payments";
import { PaymentWindow, ReceiptLinks } from "./payment-window";
import { listPath, paymentsApi, type ChargeHistory, type DiscountsAnswer } from "./payments-api";
import { amountText, changed as differs, checkNumbers, dayText, FormWindow, Line, LoadFailed, Part, requestKey, typedAmount, useAnswer, useDoing } from "./shared";

const LEDGER: Record<string, string> = { CHARGE: "Fee added", DISCOUNT: "Discount", WAIVED: "Waived", CANCELLED: "Cancelled", RESTORED: "Asked for again", PAYMENT: "Money received", COUNTED: "Counted for the fee", REFUND: "Given back" };
type Asked = "offline" | "due" | "discount";

/** One fee of one person: what is open, what was paid, what happened, and what can be done about it. */
export function ChargeWindow({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => unknown }) {
    const answer = useAnswer<ChargeHistory>(listPath(`charges/${encodeURIComponent(id)}`)), { doing, run } = useDoing(), askText = useAskText(), confirm = useConfirm(), data = answer.data, charge = data?.charge;
    const [asked, setAsked] = useState<Asked | null>(null), [payment, setPayment] = useState<string | null>(null), [link, setLink] = useState<{ url: string; expiresAt: string } | null>(null);
    const changed = () => { void answer.load(); void onChanged(); }, close = () => setAsked(null), money = (minor: number) => formatMoney(minor, charge?.currency);
    const waive = async () => {
        const note = await askText({ title: "Waive this fee?", description: `${money(charge!.openMinor)} will no longer be asked for.`, label: "Why", confirmLabel: "Waive the fee", required: true, validate: (value) => (value.trim().length < 3 ? "Say why." : null) });
        if (note !== null) await run("waive", () => paymentsApi.waive(id, note), "Fee waived", changed);
    };
    const takeOff = async (discountId: string, name: string) => {
        if (await confirm({ title: `Take "${name}" off again?`, description: "The full amount is asked for again.", confirmLabel: "Take it off" })) await run(discountId, () => paymentsApi.takeDiscount(id, discountId), "Discount taken off", changed);
    };
    const copy = (url: string) => navigator.clipboard.writeText(url).then(() => toast.success("Link copied"), () => toast.error("The link couldn't be copied. Select it and copy it yourself."));
    const state = charge ? CHARGE_STATE_LABELS[charge.state] : null, open = (charge?.openMinor ?? 0) > 0, mayChange = !!data?.can.change;
    return (
        <StandardDialog open onClose={onClose} title={charge?.name ?? "Fee"} maxWidth="md" actions={<Button variant="outline" onClick={onClose}>Close</Button>}>
            {answer.error ? <LoadFailed answer={answer} /> : !data || !charge ? <TableSkeleton rows={5} columns={3} hasToolbar={false} /> : (
                <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2"><StatusBadge tone={state!.tone}>{state!.label}</StatusBadge><span className="text-sm tabular-nums">{open ? `${money(charge.openMinor)} open` : `${money(charge.paidMinor)} paid`}{charge.dueOn && open ? `, due ${dayText(charge.dueOn)}` : ""}</span></div>
                        <div className="flex flex-wrap gap-2">
                            {open ? <Button size="sm" variant="outline" isLoading={doing === "link"} onClick={() => void run("link", async () => setLink(await paymentsApi.link(id)), null)}>Payment link</Button> : null}
                            {mayChange && open ? <><Button size="sm" variant="outline" onClick={() => setAsked("offline")}>Record a payment</Button><Button size="sm" variant="outline" onClick={() => setAsked("due")}>Change due day</Button></> : null}
                            {mayChange && open && !charge.paidMinor ? <Button size="sm" variant="outline" onClick={() => setAsked("discount")}>Give a discount</Button> : null}
                            {mayChange && open ? <Button size="sm" variant="outline" isLoading={doing === "waive"} onClick={() => void waive()}>Waive</Button> : null}
                            {mayChange && charge.waivedMinor > 0 ? <Button size="sm" variant="outline" isLoading={doing === "again"} onClick={() => void run("again", () => paymentsApi.askAgain(id), "The fee is asked for again", changed)}>Ask for it again</Button> : null}
                        </div>
                    </div>
                    <DescriptionList columns={2} items={[
                        { label: "Price", value: money(charge.amountMinor) }, ...(charge.discountMinor ? [{ label: "Taken off", value: money(charge.discountMinor) }] : []), ...(charge.taxMinor ? [{ label: "GST in it", value: money(charge.taxMinor) }] : []),
                        { label: "To pay", value: money(charge.payableMinor) }, { label: "Paid", value: money(charge.paidMinor) }, ...(charge.waivedMinor ? [{ label: "Waived", value: money(charge.waivedMinor) }] : []), ...(charge.refundedMinor ? [{ label: "Given back", value: money(charge.refundedMinor) }] : []), ...(charge.note ? [{ label: "Note", value: charge.note }] : []),
                    ]} />
                    {data.discounts.length ? <Part title="Discounts">{data.discounts.map((discount) => <Line key={discount.discountId} left={`${discount.name}${discount.code ? ` (${discount.code})` : ""}`} small={discount.givenByName ? `Given by ${discount.givenByName}` : undefined} right={money(discount.amountMinor)}>{mayChange && !charge.paidMinor ? <Button size="xs" variant="ghost" isLoading={doing === discount.discountId} onClick={() => void takeOff(discount.discountId, discount.name)}>Take off</Button> : null}</Line>)}</Part> : null}
                    <Part title="Payments">
                        {data.payments.length ? data.payments.map((row) => {
                            const label = row.problem ? { label: "Needs a look", tone: "danger" as const } : PAYMENT_STATUS_LABELS[row.status], name = [GATEWAY_LABELS[row.provider], METHOD_LABELS[row.method ?? ""]].filter(Boolean).join(", ");
                            return <Line key={row.id} left={name} small={`${formatWorkspaceDateTime(row.paidAt ?? row.createdAt)}${row.failure ? `, ${row.failure}` : ""}`} right={formatMoney(row.receivedMinor ?? row.amountMinor, row.receivedCurrency ?? row.currency)}><StatusBadge tone={label.tone}>{label.label}</StatusBadge><Button size="xs" variant="ghost" onClick={() => setPayment(row.id)}>Open</Button></Line>;
                        }) : <p className="py-2 text-sm text-muted-foreground">Nothing was paid yet.</p>}
                    </Part>
                    {data.receipts.length ? <Part title="Receipts"><div className="py-2"><ReceiptLinks receipts={data.receipts} /></div></Part> : null}
                    <Part title="What happened">{data.ledger.map((entry, index) => <Line key={index} left={LEDGER[entry.kind] ?? "Change"} small={`${formatWorkspaceDateTime(entry.createdAt)}${entry.actorName ? `, ${entry.actorName}` : ""}${typeof entry.details.note === "string" ? `: ${entry.details.note}` : ""}`} right={formatMoney(entry.amountMinor, entry.currency)} />)}</Part>
                </div>
            )}
            {asked === "offline" && charge ? <OfflineWindow id={id} openMinor={charge.openMinor} currency={charge.currency} onClose={close} onSaved={changed} /> : null}
            {asked === "due" && charge ? <DueWindow id={id} dueOn={charge.dueOn} onClose={close} onSaved={changed} /> : null}
            {asked === "discount" && charge ? <DiscountWindow id={id} portalId={charge.portalId} feeId={charge.feeId} onClose={close} onSaved={changed} /> : null}
            {payment ? <PaymentWindow id={payment} onClose={() => setPayment(null)} onChanged={changed} /> : null}
            {link ? (
                <StandardDialog open onClose={() => setLink(null)} title="Payment link" maxWidth="sm" actions={<Button variant="outline" onClick={() => setLink(null)}>Close</Button>}>
                    <div className="space-y-2">
                        <div className="flex items-center gap-2"><Input readOnly value={link.url} aria-label="Payment link" onFocus={(event) => event.currentTarget.select()} /><IconButton label="Copy the link" variant="outline" onClick={() => void copy(link.url)}><Copy className="size-4" /></IconButton></div>
                        <p className="text-sm text-muted-foreground">Anybody with this link can pay this fee, for example a parent or a company. They see only what the fee is called and its amount. The link works until {formatWorkspaceDate(link.expiresAt)} and is shown only now.</p>
                    </div>
                </StandardDialog>
            ) : null}
        </StandardDialog>
    );
}

type Small = { id: string; onClose: () => void; onSaved: () => void };
export function OfflineWindow({ id, openMinor, currency, onClose, onSaved }: Small & { openMinor: number; currency: string }) {
    const [first] = useState({ amount: amountText(openMinor), method: "BANK_TRANSFER", reference: "", note: "" }), [form, setForm] = useState(first), key = useRef<string | null>(null);
    const set = (change: Partial<typeof form>) => setForm((old) => ({ ...old, ...change }));
    return (
        <FormWindow title="Record a payment" subtitle={`${formatMoney(openMinor, currency)} is open`} saveLabel="Record payment" dirty={differs(form, first)} onClose={onClose} save={async () => {
            const amountMinor = typedAmount(form.amount);
            checkNumbers({ amountMinor }, ["amountMinor"]);
            await paymentsApi.offline(id, { amountMinor: amountMinor!, method: form.method, offlineReference: form.reference || null, note: form.note || null, requestKey: (key.current ??= requestKey()) });
            toast.success("Payment recorded"); onSaved();
        }}>
            {(errors) => <>
                <div className="grid gap-3 sm:grid-cols-2">
                    <FormField id="offline-amount" label={`Amount (${currency})`} required error={errors.amountMinor}><Input inputMode="decimal" value={form.amount} onChange={(event) => set({ amount: event.target.value })} /></FormField>
                    <SelectField id="offline-method" label="How it was paid" required value={form.method} onValueChange={(method) => set({ method })}>{OFFLINE_METHODS.map((method) => <SelectItem key={method} value={method}>{METHOD_LABELS[method]}</SelectItem>)}</SelectField>
                </div>
                <FormField id="offline-reference" label="Number of the cheque or transfer" required={form.method !== "CASH"} error={errors.offlineReference}><Input value={form.reference} maxLength={200} onChange={(event) => set({ reference: event.target.value })} /></FormField>
                <FormField id="offline-note" label="Note" error={errors.note} help="Only for your team. The person gets a receipt."><Input value={form.note} maxLength={1000} onChange={(event) => set({ note: event.target.value })} /></FormField>
            </>}
        </FormWindow>
    );
}
export function DueWindow({ id, dueOn, onClose, onSaved }: Small & { dueOn: string | null }) {
    const [day, setDay] = useState(dueOn ?? "");
    return (
        <FormWindow title="Change due day" saveLabel="Save changes" dirty={day !== (dueOn ?? "")} onClose={onClose} save={async () => { await paymentsApi.dueDay(id, day || null); toast.success("Due day changed"); onSaved(); }}>
            {(errors) => <FormField id="due-day" label="Due on" error={errors.dueOn} help="Empty: no last day."><Input type="date" value={day} onChange={(event) => setDay(event.target.value)} className="w-44" /></FormField>}
        </FormWindow>
    );
}
export function DiscountWindow({ id, portalId, feeId, onClose, onSaved }: Small & { portalId: string; feeId: string }) {
    const answer = useAnswer<DiscountsAnswer>(listPath("discounts", { portalId })), [chosen, setChosen] = useState("");
    const offered = answer.data?.discounts.filter((entry) => entry.isActive && (!entry.feeIds.length || entry.feeIds.includes(feeId))) ?? [];
    return (
        <FormWindow title="Give a discount" saveLabel="Give discount" dirty={!!chosen} onClose={onClose} save={async () => { if (!chosen) throw new Error("Choose a discount."); await paymentsApi.giveDiscount(id, chosen); toast.success("Discount given"); onSaved(); }}>
            {() => (answer.error ? <LoadFailed answer={answer} /> : answer.data && !offered.length ? <p className="text-sm text-muted-foreground">No discount fits this fee. Add one under Discounts and vouchers first.</p>
                : <SelectField id="give-discount" label="Discount" required value={chosen} onValueChange={setChosen} placeholder={answer.data ? "Choose" : "Loading…"} disabled={!answer.data} help="It lowers what is still to be paid. The person sees it.">{offered.map((entry) => <SelectItem key={entry.id} value={entry.id}>{entry.name} ({entry.percentBp ? `${entry.percentBp / 100}%` : formatMoney(entry.amountMinor ?? 0, entry.currency)})</SelectItem>)}</SelectField>)}
        </FormWindow>
    );
}
