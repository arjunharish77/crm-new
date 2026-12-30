"use client";

import { useState } from "react";
import { PageTabs, usePageTab, type PageTab } from "@/components/common/page-tabs";
import { Segmented } from "@/components/ui/segmented";
import { ChargesTab } from "./charges-tab";
import { DiscountsTab } from "./discounts-tab";
import { FeesTab } from "./fees-tab";
import { RefundsTab } from "./refunds-tab";
import { ReportTab } from "./report-tab";

// Everything about a portal's money, one topic at a time. Without `portalId` it shows all portals of the workspace.
// Money from the test address is a list of its own, never mixed with real money.

type Tab = "collected" | "fees" | "discounts" | "refunds" | "report";
const TABS: PageTab<Tab>[] = [{ value: "collected", label: "Collected and open" }, { value: "fees", label: "Fees" }, { value: "discounts", label: "Discounts and vouchers" }, { value: "refunds", label: "Refunds" }, { value: "report", label: "Report" }];

export function PortalPayments({ portalId = null }: { portalId?: string | null }) {
    const [tab, setTab] = usePageTab<Tab>(TABS, "collected", "pay"), [test, setTest] = useState(false), place = { portalId, test };
    return (
        <div className="min-w-0 space-y-3">
            <PageTabs tabs={TABS} value={tab} onChange={setTab} label="Payments" idPrefix="pay" />
            <div role="tabpanel" aria-labelledby={`pay-${tab}`} className="min-w-0 space-y-3">
                {tab !== "fees" && tab !== "discounts" ? (
                    <div className="flex flex-wrap items-center gap-2">
                        <Segmented label="Which money" value={test ? "test" : "real"} onChange={(value) => setTest(value === "test")} options={[{ value: "real", label: "Real" }, { value: "test", label: "Test" }]} />
                        {test ? <p className="text-xs text-muted-foreground">Payments made on the test address. No real money.</p> : null}
                    </div>
                ) : null}
                {tab === "collected" ? <ChargesTab key={String(test)} {...place} /> : null}
                {tab === "fees" ? <FeesTab portalId={portalId} /> : null}
                {tab === "discounts" ? <DiscountsTab portalId={portalId} /> : null}
                {tab === "refunds" ? <RefundsTab key={String(test)} {...place} /> : null}
                {tab === "report" ? <ReportTab {...place} /> : null}
            </div>
        </div>
    );
}
