"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/common/section";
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
    // The picker stacks "Shown" above "Not shown"; here they sit side by side, and the long
    // "Not shown" list scrolls inside its own box, so each object fits one screen.
    const sideBySide = "[&>div]:grid [&>div]:gap-x-6 [&>div]:gap-y-3 md:[&>div]:grid-cols-2 [&>div>section]:!m-0 [&>div>section]:min-w-0 [&>div>section:last-child_ul]:max-h-72 [&>div>section:last-child_ul]:overflow-y-auto";
    return (
        <div className="min-w-0">
            <div className="mb-1 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">Fields the agent sees, read-only, above Outcome while recording a call. Agents still see only the fields their permissions allow.</p>
                <div className="flex shrink-0 items-center gap-2">
                    {changed ? <span className="text-sm text-muted-foreground">Unsaved changes</span> : null}
                    <Button size="sm" onClick={save} disabled={saving || !changed}>{saving ? "Saving…" : "Save"}</Button>
                </div>
            </div>
            <Section layout="split" title="Lead fields" description="Shown on every disposition.">
                <div className={sideBySide}>
                    <RecordFieldsPicker objectType="LEAD" value={lead} onChange={setLead} allowPageOnly={false} label="Lead fields above the outcome" />
                </div>
            </Section>
            <Section layout="split" title="Opportunity fields" description="Shown when the disposition is for an opportunity, above its lead's fields.">
                <div className={sideBySide}>
                    <RecordFieldsPicker objectType="OPPORTUNITY" value={opportunity} onChange={setOpportunity} allowPageOnly={false} label="Opportunity fields above the outcome" />
                </div>
            </Section>
        </div>
    );
}
