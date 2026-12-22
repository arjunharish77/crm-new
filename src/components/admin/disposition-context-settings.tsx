"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { RecordFieldsPicker } from "@/components/admin/record-fields-picker";
import { forgetRecordLayout } from "@/components/records/record-details";
import type { RecordLayoutSettings } from "@/lib/record-details";

// Settings › Calling › Outcomes › Shown above the outcome (owner decisions, 22 Dec 2026): lead and
// opportunity fields the Disposition form shows read-only above Outcome. A lead's disposition shows the
// lead fields; an opportunity's shows its fields and its lead's fields. Nothing is shown until chosen.
export function DispositionContextSettings() {
    const [saved, setSaved] = useState<RecordLayoutSettings | null>(null);
    const [lead, setLead] = useState<string[]>([]);
    const [opportunity, setOpportunity] = useState<string[]>([]);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);

    const apply = (layout: RecordLayoutSettings) => {
        setSaved(layout);
        setLead(layout.dispositionLead);
        setOpportunity(layout.dispositionOpportunity);
    };
    const load = () => {
        setFailed(false);
        apiFetch<RecordLayoutSettings>("/settings/record-layout").then(apply).catch(() => setFailed(true));
    };
    useEffect(load, []);

    const changed = !!saved && (JSON.stringify(lead) !== JSON.stringify(saved.dispositionLead) || JSON.stringify(opportunity) !== JSON.stringify(saved.dispositionOpportunity));
    const save = async () => {
        setSaving(true);
        try {
            apply(await apiFetch<RecordLayoutSettings>("/settings/record-layout", { method: "PUT", body: JSON.stringify({ dispositionLead: lead, dispositionOpportunity: opportunity }) }));
            forgetRecordLayout();
            toast.success("Fields above the outcome saved");
        } catch (error: any) {
            toast.error(error?.message || "Couldn't save the fields");
        } finally {
            setSaving(false);
        }
    };

    if (failed) return <ErrorState description="Couldn't load the settings." onRetry={load} />;
    if (!saved) return <Skeleton className="h-64 w-full" />;
    return (
        <div className="space-y-3">
            <Card className="gap-4 p-4">
                <div>
                    <h2 className="font-bold">Lead fields</h2>
                    <p className="text-sm text-muted-foreground">Shown read-only above Outcome, so the agent sees them while recording the call. Agents still see only the fields their permissions allow.</p>
                </div>
                <RecordFieldsPicker objectType="LEAD" value={lead} onChange={setLead} allowPageOnly={false} label="Lead fields above the outcome" />
            </Card>
            <Card className="gap-4 p-4">
                <div>
                    <h2 className="font-bold">Opportunity fields</h2>
                    <p className="text-sm text-muted-foreground">Shown when the disposition is for an opportunity, above its lead&apos;s fields.</p>
                </div>
                <RecordFieldsPicker objectType="OPPORTUNITY" value={opportunity} onChange={setOpportunity} allowPageOnly={false} label="Opportunity fields above the outcome" />
            </Card>
            <div className="flex flex-wrap items-center gap-2">
                <Button onClick={save} disabled={saving || !changed}>{saving ? "Saving…" : "Save"}</Button>
                {changed ? <span className="text-sm text-muted-foreground">Unsaved changes</span> : null}
            </div>
        </div>
    );
}
