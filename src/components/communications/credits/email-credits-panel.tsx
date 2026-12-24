"use client";

import { useCallback, useEffect, useState } from "react";
import { Coins } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { Section, DescriptionList } from "@/components/common/section";
import { CreditBucketTable, CreditEntryTable, type CreditBucketRow, type CreditEntryRow } from "@/components/communications/credits/platform-credit-workspace";
import { formatCredits, priceText } from "@/components/communications/credits/format";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";

// Settings › Messaging & AI › Email, Credits tab (Communications P2 WP-I; a page of its own until 24 Dec
// 2026). Read only, for workspace admins: what this workspace can still send and what it has used.
// Changes are made by Unnatify (Super Admin).
// UI audit 2026-12-16: MC-01 no stale price copy; MC-02 an empty state when credits aren't set up, and
// "On hold" instead of "Waiting for confirmation".

type TenantCreditView = {
    configured: boolean;
    currency: string | null;
    priceConfigured: boolean;
    price: { unitPriceMinor: string; unitCredits: number } | null;
    included: { period: string; includedPerPeriod: number; granted: number; reserved: number; captured: number; remaining: number };
    prepaidAvailable: number;
    postpaid: { enabled: boolean; cap: number; usedThisPeriod: number };
    availableNow: number;
    held: number;
    buckets: Array<Omit<CreditBucketRow, "captured" | "amountMinor" | "currency" | "reference"> & { used: number }>;
    entries: CreditEntryRow[];
};

export function EmailCreditsPanel() {
    const [data, setData] = useState<TenantCreditView | null>(null);
    const [failed, setFailed] = useState(false);
    const load = useCallback(async () => {
        setFailed(false);
        try {
            setData(await apiFetch<TenantCreditView>("/communications/credits"));
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { void load(); }, [load]);

    if (failed) return <ErrorState title="Email credits couldn't be loaded" onRetry={load} />;
    if (!data) return <FormSkeleton rows={3} />;
    if (!data.configured) return <EmptyState icon={<Coins />} title="Email credits aren't set up yet" description="Ask Unnatify to set up email credits for this workspace." />;
    return (
        <div className="min-w-0">
            <Section title="Balance" description="One credit is used for each recipient (To, CC or BCC) of an email accepted for delivery. Used in this order: included credits for this month, then prepaid packs (soonest expiry first), then postpaid up to its limit. Read only: contact Unnatify to add credits or change your plan.">
                <DescriptionList columns={2} items={[
                    { label: "Available now", value: formatCredits(data.availableNow) },
                    { label: `Included (${data.included.period})`, value: `${formatCredits(data.included.remaining)} of ${formatCredits(data.included.granted)} left` },
                    { label: "Prepaid available", value: formatCredits(data.prepaidAvailable) },
                    { label: "Postpaid this month", value: data.postpaid.enabled ? `${formatCredits(data.postpaid.usedThisPeriod)} of ${formatCredits(data.postpaid.cap)}` : "Not available" },
                    { label: "On hold for emails being sent", value: data.held ? `${data.held} email${data.held === 1 ? "" : "s"}` : "None" },
                    { label: "Price", value: data.price && data.currency ? priceText(data.price.unitPriceMinor, data.price.unitCredits, data.currency) : "Not set: ask Unnatify to set your email price before sending" },
                ]} />
                <p className="text-xs text-muted-foreground">Included credits reset on the 1st of each month in your workspace&apos;s time zone and don&apos;t carry over.</p>
            </Section>
            <Section title="Credits">
                <CreditBucketTable buckets={data.buckets.map((bucket) => ({ ...bucket, captured: bucket.used, amountMinor: null, currency: null, reference: null }))} />
            </Section>
            <Section title="Recent activity"><CreditEntryTable entries={data.entries} currency={data.currency} /></Section>
        </div>
    );
}
