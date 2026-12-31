"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { FieldRulesTable } from "@/components/capture/field-rules-table";
import { ErrorState } from "@/components/common/error-state";
import { SaveBar } from "@/components/common/save-bar";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import type { CaptureSettings } from "@/lib/capture/settings";
import type { CaptureSettingsPage } from "@/lib/server/capture/settings";
import { differs } from "../../components/unsaved-guard";
import { AnswersTab } from "./answers-tab";
import { OpportunitiesTab } from "./opportunities-tab";

// Settings › Integrations › Capture rules (owner, 31 Dec 2026): what happens to a lead or opportunity that is there
// already when it is pushed into the CRM again, and what the sender is told. One draft, one Save.
export default function CaptureRulesPage() {
    const [page, setPage] = useState<CaptureSettingsPage | null>(null);
    const [draft, setDraft] = useState<CaptureSettings | null>(null);
    const [failure, setFailure] = useState<{ message?: string; status?: number } | null>(null);
    const [saving, setSaving] = useState(false);

    const show = (next: CaptureSettingsPage) => { setPage(next); setDraft(next.settings); };
    const load = useCallback(async () => {
        setFailure(null);
        try { show(await apiFetch<CaptureSettingsPage>("/settings/capture")); } catch (error) { setFailure(error as { message?: string; status?: number }); }
    }, []);
    useEffect(() => { void load(); }, [load]);

    const save = async () => {
        if (!page || !draft) return;
        setSaving(true);
        try {
            show(await apiFetch<CaptureSettingsPage>("/settings/capture", { method: "PUT", body: JSON.stringify({ settings: draft, version: page.version }) }));
            toast.success("Capture rules saved");
        } catch (error) {
            toast.error((error as Error)?.message || "Couldn't save the capture rules");
        } finally { setSaving(false); }
    };

    return (
        <div className="min-w-0">
            <PageHeader title="Capture rules" description="What happens when a lead or opportunity is sent to the CRM by a form, a website, an ad, an app or the API." />
            {failure ? <ErrorState kind={failure.status === 403 ? "permission" : undefined} description={failure.status === 403 ? failure.message : "The capture rules couldn't be loaded."} onRetry={load} /> : !page || !draft ? <FormSkeleton rows={6} label="Loading capture rules" /> : (
                <>
                    <SettingsSections label="Capture rules" sections={[
                        { id: "leads", label: "Leads", content: (
                            <div className="space-y-3">
                                <p className="max-w-3xl text-sm text-muted-foreground">
                                    A lead that comes in again is updated by these rules. It is recognised by your <Link href="/dashboard/settings/data/duplicates" className="text-primary hover:underline">duplicate rules</Link>, or by its phone or email when there are none. An empty value never clears a field. Forms that anybody can open, and forms in ads, never update a phone number or email.
                                </p>
                                <FieldRulesTable fields={page.leadFields} rules={draft.lead.rules} disabled={saving} onChange={(rules) => setDraft({ ...draft, lead: { rules } })} />
                            </div>
                        ) },
                        { id: "opportunities", label: "Opportunities", content: <OpportunitiesTab types={page.types} settings={draft} disabled={saving} onChange={setDraft} /> },
                        { id: "answers", label: "Answers and alerts", content: <AnswersTab connections={page.connections} settings={draft} disabled={saving} onChange={setDraft} /> },
                    ]} />
                    <SaveBar dirty={differs(draft, page.settings)} saving={saving} onSave={() => void save()} onDiscard={() => setDraft(page.settings)} />
                </>
            )}
        </div>
    );
}
