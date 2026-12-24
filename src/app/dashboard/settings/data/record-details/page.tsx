"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { RecordFieldsColumns } from "./fields-columns";
import { forgetRecordLayout } from "@/components/records/record-details";
import { DEFAULT_DETAIL_KEYS, type RecordLayoutSettings } from "@/lib/record-details";

const TABS = [
    { value: "LEAD", label: "Leads" },
    { value: "OPPORTUNITY", label: "Opportunities" },
] as const;

// Settings › Data model › Record details (owner decisions, 22 Dec 2026): which fields the Lead Details
// and Opportunity Details boxes show on the record pages, for the whole workspace, and in what order.
export default function RecordDetailsSettingsPage() {
    const [tab, setTab] = usePageTab(TABS, "LEAD", "object");
    const [saved, setSaved] = useState<RecordLayoutSettings | null>(null);
    const [draft, setDraft] = useState<string[]>([]);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const listKey = tab === "LEAD" ? "leadDetails" : "opportunityDetails";

    const load = () => {
        setFailed(false);
        apiFetch<RecordLayoutSettings>("/settings/record-layout")
            .then((layout) => setSaved(layout))
            .catch(() => setFailed(true));
    };
    useEffect(load, []);
    useEffect(() => { if (saved) setDraft(saved[listKey]); }, [saved, listKey]);

    const changed = !!saved && JSON.stringify(draft) !== JSON.stringify(saved[listKey]);
    const save = async () => {
        setSaving(true);
        try {
            const next = await apiFetch<RecordLayoutSettings>("/settings/record-layout", { method: "PUT", body: JSON.stringify({ [listKey]: draft }) });
            setSaved(next);
            forgetRecordLayout();
            toast.success(`${tab === "LEAD" ? "Lead" : "Opportunity"} Details saved`);
        } catch (error: any) {
            toast.error(error?.message || "Couldn't save the fields");
        } finally {
            setSaving(false);
        }
    };

    const name = tab === "LEAD" ? "Lead Details" : "Opportunity Details";
    return (
        <div className="min-w-0">
            <PageHeader
                title="Record details"
                description="The fields of the Details box on a lead or an opportunity, for everyone. People still see only what their permissions allow."
                meta={changed ? <span>Unsaved changes</span> : null}
                secondaryActions={<Button variant="outline" onClick={() => setDraft(DEFAULT_DETAIL_KEYS[tab])} disabled={saving || !saved}>Reset to default</Button>}
                primaryAction={<Button onClick={save} isLoading={saving} disabled={!changed}>Save</Button>}
            />
            <PageTabs tabs={TABS} value={tab} onChange={setTab} label="Object" className="mb-4" />
            <div role="tabpanel" aria-labelledby={`tab-${tab}`}>
                {failed ? <ErrorState description="Couldn't load the settings." onRetry={load} /> : !saved ? <Skeleton className="h-64 w-full" /> : (
                    <Card className="max-w-4xl gap-0 overflow-hidden py-0">
                        <RecordFieldsColumns key={tab} objectType={tab} value={draft} onChange={setDraft} label={name} />
                    </Card>
                )}
            </div>
        </div>
    );
}
