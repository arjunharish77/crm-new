"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";

// Settings › Messaging › Email alerts (Communications P2 WP-L, spec §10 notification defaults).
// Tenant Admins choose which email problems notify the person who sent the email, and when admins
// are warned about low email credits. Each person can still mute these for themselves in their
// own preferences.

type Settings = {
    notifySenderOnBounce: boolean;
    notifySenderOnComplaint: boolean;
    notifySenderOnFailure: boolean;
    lowCreditAlertsEnabled: boolean;
    lowCreditThreshold: number;
};

const SENDER_RULES: Array<{ key: keyof Settings; label: string; hint: string }> = [
    { key: "notifySenderOnBounce", label: "An email bounces", hint: "The recipient's mail server refused it permanently." },
    { key: "notifySenderOnComplaint", label: "An email is marked as spam", hint: "The recipient reported it." },
    { key: "notifySenderOnFailure", label: "An email fails", hint: "It couldn't be sent or was rejected before delivery." },
];

// UI audit 2026-12-16 (MA-01): split sections like the sibling pages; the alert level is locked while the
// low-credit warning is off.
export default function EmailAlertsPage() {
    const [settings, setSettings] = useState<Settings | null>(null);
    const [threshold, setThreshold] = useState("");
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            const response = await apiFetch<{ settings: Settings }>("/communications/notification-settings");
            setSettings(response.settings);
            setThreshold(String(response.settings.lowCreditThreshold));
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { void load(); }, [load]);

    const save = async (patch: Partial<Settings>) => {
        setSaving(true);
        try {
            const response = await apiFetch<{ settings: Settings }>("/communications/notification-settings", { method: "PUT", body: JSON.stringify(patch), headers: { "Content-Type": "application/json" } });
            setSettings(response.settings);
            setThreshold(String(response.settings.lowCreditThreshold));
            toast.success("Email alerts saved");
        } catch {
            toast.error("Email alerts couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    const thresholdValue = Number(threshold);
    const thresholdValid = threshold.trim() !== "" && Number.isInteger(thresholdValue) && thresholdValue >= 0 && thresholdValue <= 100_000_000;

    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Email alerts" description="Routine events (sent, delivered) never notify anyone. These alerts cover problems only." />
            {failed ? <ErrorState title="Email alerts couldn't be loaded" onRetry={load} /> : !settings ? (
                <FormSkeleton rows={3} />
            ) : (
                <div className="min-w-0">
                    <Section title="Tell the sender when" layout="split" description="Only the person who sent the email is notified, once per email. Emails sent by workflows, the API or campaigns notify nobody here.">
                        <div className="space-y-3">
                            {SENDER_RULES.map((rule) => (
                                <div key={rule.key} className="flex items-start justify-between gap-4">
                                    <div className="min-w-0">
                                        <Label htmlFor={rule.key}>{rule.label}</Label>
                                        <p className="text-sm text-muted-foreground">{rule.hint}</p>
                                    </div>
                                    <Switch id={rule.key} checked={settings[rule.key] as boolean} disabled={saving} onCheckedChange={(checked) => save({ [rule.key]: !!checked })} />
                                </div>
                            ))}
                        </div>
                    </Section>
                    <Section title="Low email credits" layout="split" description="Workspace admins are notified once when the credits available drop to this level, and again only after the balance has gone back above it.">
                        <div className="space-y-3">
                            <div className="flex items-start justify-between gap-4">
                                <Label htmlFor="low-credit-enabled">Warn admins about low credits</Label>
                                <Switch id="low-credit-enabled" checked={settings.lowCreditAlertsEnabled} disabled={saving} onCheckedChange={(checked) => save({ lowCreditAlertsEnabled: !!checked })} />
                            </div>
                            <div className="flex flex-wrap items-end gap-2">
                                <div className="space-y-1">
                                    <Label htmlFor="low-credit-threshold">Alert level (credits)</Label>
                                    <Input id="low-credit-threshold" inputMode="numeric" className="w-40" value={threshold} disabled={!settings.lowCreditAlertsEnabled} onChange={(event) => setThreshold(event.target.value)} aria-invalid={!thresholdValid} />
                                </div>
                                <Button variant="outline" disabled={saving || !settings.lowCreditAlertsEnabled || !thresholdValid || thresholdValue === settings.lowCreditThreshold} onClick={() => save({ lowCreditThreshold: thresholdValue })}>Save level</Button>
                            </div>
                            {!thresholdValid ? <p className="text-sm text-destructive">Enter a whole number of credits (0 or more).</p> : null}
                        </div>
                    </Section>
                </div>
            )}
        </div>
    );
}
