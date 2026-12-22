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
import { RecordFieldsPicker } from "@/components/admin/record-fields-picker";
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
            <PageHeader title="Record details" description="The fields the Details box shows on lead and opportunity pages, for everyone in the workspace. People still see only the fields their permissions allow." />
            <PageTabs tabs={TABS} value={tab} onChange={setTab} label="Object" className="mb-4" />
            <div role="tabpanel" aria-labelledby={`tab-${tab}`}>
                {failed ? <ErrorState description="Couldn't load the settings." onRetry={load} /> : !saved ? <Skeleton className="h-64 w-full" /> : (
                    <Card className="gap-4 p-4">
                        <div>
                            <h2 className="font-bold">{name}</h2>
                            <p className="text-sm text-muted-foreground">Shown at the top of each {tab === "LEAD" ? "lead" : "opportunity"}&apos;s summary. Custom fields come from Objects &amp; fields.</p>
                        </div>
                        <RecordFieldsPicker key={tab} objectType={tab} value={draft} onChange={setDraft} allowPageOnly label={name} />
                        <div className="flex flex-wrap items-center gap-2">
                            <Button onClick={save} disabled={saving || !changed}>{saving ? "Saving…" : "Save"}</Button>
                            <Button variant="outline" onClick={() => setDraft(DEFAULT_DETAIL_KEYS[tab])} disabled={saving}>Reset to default</Button>
                            {changed ? <span className="text-sm text-muted-foreground">Unsaved changes</span> : null}
                        </div>
                    </Card>
                )}
            </div>
        </div>
    );
}
