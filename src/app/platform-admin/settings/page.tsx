"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { PageHeader } from "@/components/layout/page-header";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { apiFetch } from "@/lib/api";

type Settings = { helpCentreVisible: boolean };

// Super Admin › Platform settings: one place for what holds for every workspace.
export default function PlatformSettingsPage() {
    const [settings, setSettings] = useState<Settings | null>(null);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const load = () => { setFailed(false); apiFetch<Settings>("/platform-admin/settings").then(setSettings).catch(() => setFailed(true)); };
    useEffect(load, []);
    const save = async (next: Settings) => {
        setSaving(true);
        try {
            setSettings(await apiFetch<Settings>("/platform-admin/settings", { method: "PUT", body: JSON.stringify(next) }));
            toast.success(next.helpCentreVisible ? "The help centre is shown" : "The help centre is hidden");
        } catch (error) {
            toast.error((error as Error)?.message || "The change couldn't be saved");
        } finally {
            setSaving(false);
        }
    };
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Platform settings" description="These hold for every workspace." />
            {failed ? <ErrorState description="The platform settings couldn't be loaded." onRetry={load} /> : !settings ? <FormSkeleton label="Loading the platform settings" /> : (
                <Card className="max-w-3xl px-4 py-3">
                    <div className="flex items-start justify-between gap-4">
                        <div className="min-w-0 space-y-1">
                            <Label htmlFor="help-centre-visible" className="text-sm font-medium">Show the help centre</Label>
                            <p id="help-centre-visible-help" className="text-sm text-muted-foreground">
                                On: people find it on the sign-in page, with the Help button and in the account menu. Off: nothing in the CRM mentions it, and search engines are asked not to list it. <a href="/help" target="_blank" rel="noopener" className="text-primary underline underline-offset-4 hover:no-underline">The help centre&apos;s own address</a> always opens. People who have the CRM open see a change after they reload the page.
                            </p>
                        </div>
                        <Switch id="help-centre-visible" aria-describedby="help-centre-visible-help" checked={settings.helpCentreVisible} disabled={saving} onCheckedChange={(on) => void save({ helpCentreVisible: on })} />
                    </div>
                </Card>
            )}
        </div>
    );
}
