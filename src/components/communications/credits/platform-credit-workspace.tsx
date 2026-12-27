"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Section, DescriptionList } from "@/components/common/section";
import { formatWorkspaceDateTime, workspaceDateTimeInputToIso } from "@/lib/date-format";
import { BUCKET_LABEL, ENTRY_LABEL, formatCredits, formatMinor, newRequestKey, parseMajorToMinor, priceText } from "./format";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { SettingsSections } from "@/components/layout/settings-sections";
import { humanizeEnum } from "@/lib/display/status";

// Super Admin › Email credits › one workspace (Communications P2 WP-I; audit A01 manual settlement).
// Settings, prepaid packs, adjustments and payments recorded by hand. Every form needs a reason; the
// server audits each change in the platform audit log and the workspace's own audit log.

export type CreditBucketRow = {
    id: string; kind: string; periodKey: string | null; expiresAt: string | null; createdAt: string | null; granted: number; reserved: number; captured: number;
    expired: number; available: number; isExpired: boolean; amountMinor: string | null; currency: string | null; reference: string | null;
};
export type CreditEntryRow = {
    id: string; entryType: string; credits: number; amountMinor: string | null; currency: string | null; settlementKind: string | null; intentRef: string | null;
    bucketKind: string | null; reason: string | null; reference: string | null; createdAt: string | null; actorType?: string; actorUserId?: string | null;
};
export type PlatformCreditDetail = {
    tenantId: string; tenantName: string; configured: boolean;
    account: { currency: string; includedQuotaPerPeriod: number; postpaidEnabled: boolean; postpaidCapCredits: number } | null;
    priceConfigured: boolean; price: { id: string; unitPriceMinor: string; unitCredits: number; scope: string } | null;
    included: { period: string; includedPerPeriod: number; granted: number; reserved: number; captured: number; remaining: number };
    prepaidAvailable: number; postpaid: { enabled: boolean; cap: number; usedThisPeriod: number }; availableNow: number;
    reservations: Record<string, number>; buckets: CreditBucketRow[];
    statement: { currency: string; prepaidReceivableMinor: string; postpaidChargesMinor: string; settledMinor: string; outstandingMinor: string } | null;
    entries: CreditEntryRow[];
    mismatches: Array<{ id: string; kind: string; intentRef: string | null; detectedAt: string | null }>;
};

export type CreditAction = { action: "ACCOUNT" | "GRANT" | "ADJUST" | "SETTLE" } & Record<string, unknown>;

function ReasonField({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
    return (
        <div className="space-y-1">
            <Label htmlFor={id}>Reason (kept in the audit log)</Label>
            <Textarea id={id} rows={2} value={value} onChange={(event) => onChange(event.target.value)} maxLength={1000} />
        </div>
    );
}

const reasonOk = (value: string) => value.trim().length >= 3;
const wholeOk = (value: string, min: number) => /^\d+$/.test(value.trim()) && Number(value) >= min && Number(value) <= 1_000_000_000;

function AccountForm({ detail, onSubmit, busy }: { detail: PlatformCreditDetail; onSubmit: (action: CreditAction) => Promise<boolean>; busy: boolean }) {
    const account = detail.account;
    const [currency, setCurrency] = useState(account?.currency ?? "INR");
    const [included, setIncluded] = useState(String(account?.includedQuotaPerPeriod ?? 0));
    const [postpaid, setPostpaid] = useState(account?.postpaidEnabled ?? false);
    const [cap, setCap] = useState(String(account?.postpaidCapCredits ?? 0));
    const [reason, setReason] = useState("");
    const valid = /^[A-Z]{3}$/.test(currency) && wholeOk(included, 0) && wholeOk(cap, 0) && reasonOk(reason);
    const submit = async () => {
        if (await onSubmit({ action: "ACCOUNT", currency, includedQuotaPerPeriod: Number(included), postpaidEnabled: postpaid, postpaidCapCredits: Number(cap), reason })) setReason("");
    };
    return (
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            <div className="space-y-1">
                <Label htmlFor="credit-currency">Currency (3-letter code)</Label>
                <Input id="credit-currency" value={currency} maxLength={3} onChange={(event) => setCurrency(event.target.value.toUpperCase())} />
                <p className="text-xs text-muted-foreground">Fixed once the workspace has any credit history.</p>
            </div>
            <div className="space-y-1">
                <Label htmlFor="credit-included">Included credits per month</Label>
                <Input id="credit-included" inputMode="numeric" value={included} onChange={(event) => setIncluded(event.target.value)} />
                <p className="text-xs text-muted-foreground">Resets on the 1st in the workspace&apos;s time zone. Unused credits don&apos;t carry over.</p>
            </div>
            <div className="flex items-center gap-2 pt-4">
                <Switch id="credit-postpaid" checked={postpaid} onCheckedChange={setPostpaid} />
                <Label htmlFor="credit-postpaid">Postpaid allowed</Label>
            </div>
            <div className="space-y-1">
                <Label htmlFor="credit-cap">Postpaid cap per month (credits)</Label>
                <Input id="credit-cap" inputMode="numeric" value={cap} onChange={(event) => setCap(event.target.value)} />
                <p className="text-xs text-muted-foreground">Always a hard cap. Used only after included and prepaid credits.</p>
            </div>
            <div className="sm:col-span-2"><ReasonField id="credit-account-reason" value={reason} onChange={setReason} /></div>
            <div className="sm:col-span-2"><Button type="submit" disabled={!valid || busy}>Save settings</Button></div>
        </form>
    );
}

function GrantForm({ currency, onSubmit, busy }: { currency: string; onSubmit: (action: CreditAction) => Promise<boolean>; busy: boolean }) {
    const [credits, setCredits] = useState("");
    const [amount, setAmount] = useState("0");
    const [expiresAt, setExpiresAt] = useState("");
    const [reference, setReference] = useState("");
    const [reason, setReason] = useState("");
    const [requestKey, setRequestKey] = useState(newRequestKey);
    const amountMinor = parseMajorToMinor(amount, currency);
    const valid = wholeOk(credits, 1) && amountMinor !== null && reasonOk(reason);
    const submit = async () => {
        const ok = await onSubmit({ action: "GRANT", credits: Number(credits), amountMinor, currency, expiresAt: workspaceDateTimeInputToIso(expiresAt), reference, reason, requestKey });
        if (ok) { setCredits(""); setAmount("0"); setExpiresAt(""); setReference(""); setReason(""); setRequestKey(newRequestKey()); }
    };
    return (
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            <div className="space-y-1">
                <Label htmlFor="grant-credits">Credits</Label>
                <Input id="grant-credits" inputMode="numeric" value={credits} onChange={(event) => setCredits(event.target.value)} />
            </div>
            <div className="space-y-1">
                <Label htmlFor="grant-amount">Pack price ({currency})</Label>
                <Input id="grant-amount" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} aria-invalid={amountMinor === null || undefined} />
                <p className="text-xs text-muted-foreground">0 for a free grant. Recorded as owed until a payment is recorded.</p>
            </div>
            <div className="space-y-1">
                <Label htmlFor="grant-expiry">Expires (optional)</Label>
                <Input id="grant-expiry" type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} />
                <p className="text-xs text-muted-foreground">Leave empty for no expiry.</p>
            </div>
            <div className="space-y-1">
                <Label htmlFor="grant-reference">Reference (optional)</Label>
                <Input id="grant-reference" value={reference} maxLength={200} onChange={(event) => setReference(event.target.value)} />
            </div>
            <div className="sm:col-span-2"><ReasonField id="grant-reason" value={reason} onChange={setReason} /></div>
            <div className="sm:col-span-2"><Button type="submit" disabled={!valid || busy}>Add prepaid credits</Button></div>
        </form>
    );
}

function AdjustForm({ buckets, onSubmit, busy }: { buckets: CreditBucketRow[]; onSubmit: (action: CreditAction) => Promise<boolean>; busy: boolean }) {
    const prepaid = buckets.filter((bucket) => bucket.kind === "PREPAID");
    const [bucketId, setBucketId] = useState(prepaid[0]?.id ?? "");
    const [delta, setDelta] = useState("");
    const [reason, setReason] = useState("");
    const [requestKey, setRequestKey] = useState(newRequestKey);
    const valid = !!bucketId && /^-?\d+$/.test(delta.trim()) && Number(delta) !== 0 && reasonOk(reason);
    if (!prepaid.length) return <p className="text-sm text-muted-foreground">Adjustments apply to prepaid grants. Add one first.</p>;
    const submit = async () => {
        if (await onSubmit({ action: "ADJUST", bucketId, deltaCredits: Number(delta), reason, requestKey })) { setDelta(""); setReason(""); setRequestKey(newRequestKey()); }
    };
    return (
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            <div className="space-y-1">
                <Label htmlFor="adjust-bucket">Prepaid grant</Label>
                <OptionSelect id="adjust-bucket" value={bucketId} onValueChange={setBucketId}
                    options={prepaid.map((bucket) => ({ value: bucket.id, label: `${formatWorkspaceDateTime(bucket.createdAt)}: ${formatCredits(bucket.available)} of ${formatCredits(bucket.granted)} available` }))} />
            </div>
            <div className="space-y-1">
                <Label htmlFor="adjust-delta">Credits to add (+) or deduct (-)</Label>
                <Input id="adjust-delta" inputMode="numeric" value={delta} onChange={(event) => setDelta(event.target.value)} />
            </div>
            <div className="sm:col-span-2"><ReasonField id="adjust-reason" value={reason} onChange={setReason} /></div>
            <div className="sm:col-span-2"><Button type="submit" variant="outline" disabled={!valid || busy}>Record adjustment</Button></div>
        </form>
    );
}

function SettleForm({ currency, onSubmit, busy }: { currency: string; onSubmit: (action: CreditAction) => Promise<boolean>; busy: boolean }) {
    const [amount, setAmount] = useState("");
    const [kind, setKind] = useState("PREPAID");
    const [reference, setReference] = useState("");
    const [reason, setReason] = useState("");
    const [requestKey, setRequestKey] = useState(newRequestKey);
    const amountMinor = parseMajorToMinor(amount, currency);
    const valid = amountMinor !== null && amountMinor !== "0" && reasonOk(reason);
    const submit = async () => {
        if (await onSubmit({ action: "SETTLE", amountMinor, currency, settlementKind: kind, reference, reason, requestKey })) {
            setAmount(""); setReference(""); setReason(""); setRequestKey(newRequestKey());
        }
    };
    return (
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            <div className="space-y-1">
                <Label htmlFor="settle-amount">Amount received ({currency})</Label>
                <Input id="settle-amount" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
            </div>
            <div className="space-y-1">
                <Label htmlFor="settle-kind">For</Label>
                <OptionSelect id="settle-kind" value={kind} onValueChange={setKind}
                    options={[{ value: "PREPAID", label: "Prepaid packs" }, { value: "POSTPAID", label: "Postpaid use" }, { value: "OTHER", label: "Other" }]} />
            </div>
            <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="settle-reference">Payment reference (optional)</Label>
                <Input id="settle-reference" value={reference} maxLength={200} onChange={(event) => setReference(event.target.value)} />
            </div>
            <div className="sm:col-span-2"><ReasonField id="settle-reason" value={reason} onChange={setReason} /></div>
            <div className="sm:col-span-2"><Button type="submit" variant="outline" disabled={!valid || busy}>Record payment</Button></div>
        </form>
    );
}

export function CreditBucketTable({ buckets, showMoney }: { buckets: CreditBucketRow[]; showMoney?: boolean }) {
    if (!buckets.length) return <p className="text-sm text-muted-foreground">No credits yet.</p>;
    return (
        <div className="min-w-0 overflow-x-auto">
            <Table exportName="Credit grants" data-phone-cards>
                <TableHeader>
                    <TableRow>
                        <TableHead>Type</TableHead>
                        <TableHead>Period or expiry</TableHead>
                        <TableHead className="text-right">Granted</TableHead>
                        <TableHead className="text-right">Used</TableHead>
                        <TableHead className="text-right">Reserved</TableHead>
                        <TableHead className="text-right">Expired</TableHead>
                        <TableHead className="text-right">Available</TableHead>
                        {showMoney ? <TableHead className="text-right">Pack price</TableHead> : null}
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {buckets.map((bucket) => (
                        <TableRow key={bucket.id}>
                            <TableCell>{BUCKET_LABEL[bucket.kind] ?? bucket.kind}</TableCell>
                            <TableCell>{bucket.periodKey ?? (bucket.expiresAt ? `${bucket.isExpired ? "Expired" : "Expires"} ${formatWorkspaceDateTime(bucket.expiresAt)}` : "No expiry")}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatCredits(bucket.granted)}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatCredits(bucket.captured)}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatCredits(bucket.reserved)}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatCredits(bucket.expired)}</TableCell>
                            <TableCell className="text-right tabular-nums font-medium">{formatCredits(bucket.available)}</TableCell>
                            {showMoney ? <TableCell className="text-right tabular-nums">{formatMinor(bucket.amountMinor, bucket.currency)}</TableCell> : null}
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </div>
    );
}

export function CreditEntryTable({ entries, currency }: { entries: CreditEntryRow[]; currency: string | null }) {
    if (!entries.length) return <p className="text-sm text-muted-foreground">No activity yet.</p>;
    return (
        <div className="min-w-0 overflow-x-auto">
            <Table exportName="Credit history" data-phone-cards>
                <TableHeader>
                    <TableRow>
                        <TableHead>When</TableHead>
                        <TableHead>What</TableHead>
                        <TableHead>From</TableHead>
                        <TableHead className="text-right">Credits</TableHead>
                        <TableHead className="text-right">Amount</TableHead>
                        <TableHead>Message or note</TableHead>
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {entries.map((entry) => (
                        <TableRow key={entry.id}>
                            <TableCell className="whitespace-nowrap">{formatWorkspaceDateTime(entry.createdAt)}</TableCell>
                            <TableCell>{ENTRY_LABEL[entry.entryType] ?? entry.entryType}</TableCell>
                            <TableCell>{entry.bucketKind ? BUCKET_LABEL[entry.bucketKind] ?? entry.bucketKind : "-"}</TableCell>
                            <TableCell className="text-right tabular-nums">{entry.entryType === "SETTLE" ? "-" : formatCredits(entry.credits)}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatMinor(entry.amountMinor, entry.currency ?? currency)}</TableCell>
                            <TableCell className="max-w-xs break-words text-sm text-muted-foreground">{entry.intentRef ?? entry.reason ?? entry.reference ?? "-"}</TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </div>
    );
}

export function PlatformCreditWorkspace({ detail, onAction, busy, onClose }: { detail: PlatformCreditDetail; onAction: (action: CreditAction) => Promise<boolean>; busy: boolean; onClose?: () => void }) {
    const currency = detail.account?.currency ?? "INR";
    // One part at a time (UI review 23 Dec 2026: eight sections under each other made a very long page).
    // Each part keeps what was typed in it while another is open.
    return (
        <div className="min-w-0 space-y-3 rounded-lg border bg-card px-4 py-3" data-credit-workspace={detail.tenantId}>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <h2 className="min-w-0 break-words text-sm font-semibold">Credits for {detail.tenantName}</h2>
                {onClose ? <Button type="button" size="sm" variant="ghost" onClick={onClose}>Close</Button> : null}
            </div>
            <SettingsSections label="Credits section" urlKey={null} sections={[
                { id: "balance", label: "Balance", content: (
                    <div className="min-w-0">
                        <Section title="Balance" description="Credits are used in this order: included this month, then prepaid packs (soonest expiry first), then postpaid up to its cap.">
                            <DescriptionList columns={2} items={[
                                { label: "Available now", value: formatCredits(detail.availableNow) },
                                { label: `Included (${detail.included.period})`, value: `${formatCredits(detail.included.remaining)} of ${formatCredits(detail.included.granted)} left` },
                                { label: "Prepaid available", value: formatCredits(detail.prepaidAvailable) },
                                { label: "Postpaid this month", value: detail.postpaid.enabled ? `${formatCredits(detail.postpaid.usedThisPeriod)} of ${formatCredits(detail.postpaid.cap)}` : "Not allowed" },
                                { label: "Price", value: detail.price ? `${priceText(detail.price.unitPriceMinor, detail.price.unitCredits, currency)} (${detail.price.scope === "TENANT" ? "this workspace" : "platform default"})` : "No price set: sending is blocked" },
                                { label: "On hold (no answer from the provider yet)", value: String(detail.reservations.HELD ?? 0) },
                            ]} />
                            {detail.statement ? (
                                <DescriptionList columns={2} items={[
                                    { label: "Prepaid packs owed", value: formatMinor(detail.statement.prepaidReceivableMinor, currency) },
                                    { label: "Postpaid charges", value: formatMinor(detail.statement.postpaidChargesMinor, currency) },
                                    { label: "Payments recorded", value: formatMinor(detail.statement.settledMinor, currency) },
                                    { label: "Outstanding", value: formatMinor(detail.statement.outstandingMinor, currency) },
                                ]} />
                            ) : null}
                        </Section>
                        {detail.mismatches.length ? (
                            <Section title="Differences found by the daily check" description="Put right with an adjustment; the history is never rewritten.">
                                <ul className="space-y-1 text-sm">
                                    {detail.mismatches.map((mismatch) => <li key={mismatch.id} title={mismatch.kind}>{formatWorkspaceDateTime(mismatch.detectedAt)}: {humanizeEnum(mismatch.kind)}{mismatch.intentRef ? ` (${mismatch.intentRef})` : ""}</li>)}
                                </ul>
                            </Section>
                        ) : null}
                        <Section title="Credit grants"><CreditBucketTable buckets={detail.buckets} showMoney /></Section>
                    </div>
                ) },
                { id: "settings", label: "Settings", content: (
                    <Section title="Settings" layout="split" description="Changes apply at once, including to this month's included credits (never below what is already used).">
                        <AccountForm key={`${detail.tenantId}-${JSON.stringify(detail.account)}`} detail={detail} onSubmit={onAction} busy={busy} />
                    </Section>
                ) },
                { id: "grant", label: "Add prepaid credits", content: (
                    <Section title="Add prepaid credits" layout="split" description="A prepaid pack. Grants with the soonest expiry are used first; grants without expiry last.">
                        <GrantForm currency={currency} onSubmit={onAction} busy={busy} />
                    </Section>
                ) },
                { id: "adjust", label: "Adjust a grant", content: (
                    <Section title="Adjust a prepaid grant" layout="split" description="Corrections are added as new entries; nothing is edited or deleted.">
                        <AdjustForm key={detail.buckets.length} buckets={detail.buckets} onSubmit={onAction} busy={busy} />
                    </Section>
                ) },
                { id: "payment", label: "Record a payment", content: (
                    <Section title="Record a payment" layout="split" description="Money received outside the app, recorded by hand. Separate from partner invoices.">
                        {detail.account ? <SettleForm currency={currency} onSubmit={onAction} busy={busy} /> : <p className="text-sm text-muted-foreground">Save the settings first.</p>}
                    </Section>
                ) },
                { id: "history", label: "History", content: (
                    <Section title="History" description="Every change, newest first. Entries are never changed or removed."><CreditEntryTable entries={detail.entries} currency={currency} /></Section>
                ) },
            ]} />
        </div>
    );
}
