"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Section } from "@/components/common/section";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { afterSectionSave, sectionSaveBody } from "@/lib/communication-preferences/section-save";
import { emailSettingsHref } from "@/components/communications/email-settings-links";

// Settings › Messaging & AI › Email, Preferences tab (Communications P2 WP-H, simplified by the owner
// decision of 14 Dec 2026: do-not-contact flags replace per-purpose consent for sending). The workspace
// postal address (printed in marketing footers; WP-J refuses block templates without it) and the public
// preference page's links (input I6). Every change is audited. The suppression list is the next tab.
// The consent purposes admin is no longer shown: purposes no longer decide who can be emailed (the lead's
// Do not Email flag and the suppression list do). Its API and tables stay (P2 WP-H report; DNC report).
// UI audit 2026-12-16: MP-02 the consent policy version field is no longer shown (its stored value is kept
// and saved back unchanged). MP-01: each form saves its own fields.

type Settings = { displayName: string | null; privacyPolicyUrl: string | null; acceptableUseUrl: string | null; supportEmail: string | null; supportUrl: string | null; policyVersion: string | null; postalAddress: string | null };

const SETTINGS_FIELDS: Array<{ key: Exclude<keyof Settings, "postalAddress" | "policyVersion">; label: string; placeholder: string; help: string }> = [
    { key: "displayName", label: "Sender name on the page", placeholder: "Your workspace name", help: "Leave empty to use the workspace name." },
    { key: "privacyPolicyUrl", label: "Privacy policy link", placeholder: "https://…", help: "Shown at the bottom of the page. Not shown when empty." },
    { key: "acceptableUseUrl", label: "Acceptable use link", placeholder: "https://…", help: "Not shown when empty." },
    { key: "supportEmail", label: "Support email", placeholder: "help@example.com", help: "For questions about emails." },
    { key: "supportUrl", label: "Help page link", placeholder: "https://…", help: "Not shown when empty." },
];

export function EmailPreferencesPanel() {
    const [settings, setSettings] = useState<Settings | null>(null);
    const [savedSettings, setSavedSettings] = useState<Settings | null>(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            const loaded = await apiFetch<Settings>("/communications/preferences/settings");
            setSettings(loaded);
            setSavedSettings(loaded);
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { void load(); }, [load]);

    // MP-01: save one section; afterwards only that section takes the stored values, so unsaved edits in
    // the other form stay as they are.
    const saveSection = async (section: "postal" | "page") => {
        if (!settings || !savedSettings) return;
        setBusy(true);
        try {
            await apiFetch("/communications/preferences/settings", { method: "PUT", body: JSON.stringify(sectionSaveBody(section, savedSettings, settings)) });
            const fresh = await apiFetch<Settings>("/communications/preferences/settings");
            setSavedSettings(fresh);
            setSettings((current) => (current ? afterSectionSave(section, current, fresh) : fresh));
            toast.success(section === "postal" ? "Postal address saved" : "Preference page saved");
        } catch (caught: any) {
            toast.error(caught?.message || "That couldn't be saved");
        } finally {
            setBusy(false);
        }
    };

    if (failed) return <ErrorState description="Email preferences couldn't be loaded." onRetry={load} />;
    if (!settings) return <FormSkeleton rows={3} />;

    return (
        <div className="min-w-0">
            <Section layout="split" id="postal-address" title="Postal address" description="Printed at the bottom of marketing emails. Emails built with the template builder can't be sent until it is set.">
                <form className="max-w-xl space-y-2" onSubmit={(event) => { event.preventDefault(); void saveSection("postal"); }}>
                    <Label htmlFor="setting-postalAddress">Workspace postal address</Label>
                    <Textarea id="setting-postalAddress" rows={3} maxLength={500} value={settings.postalAddress ?? ""} placeholder={"Building, street\nCity, postcode\nCountry"} onChange={(event) => setSettings({ ...settings, postalAddress: event.target.value })} />
                    <p className="text-xs text-muted-foreground">5 to 500 characters. Who can be emailed is decided by each lead&apos;s Do not Email flag and the <Link className="underline underline-offset-2" href={emailSettingsHref("suppressions")}>suppression list</Link>.</p>
                    <Button type="submit" disabled={busy}>Save postal address</Button>
                </form>
            </Section>
            <Section layout="split" id="page" title="Preference page" description="The page people reach from the unsubscribe link in your emails. Unsubscribing there turns on Do not Email for every lead with that address. It works without signing in and shows only these links, the sender name and a masked address.">
                <form className="grid max-w-3xl gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void saveSection("page"); }}>
                    {SETTINGS_FIELDS.map((field) => (
                        <div key={field.key} className="space-y-1">
                            <Label htmlFor={`setting-${field.key}`}>{field.label}</Label>
                            <Input id={`setting-${field.key}`} value={settings[field.key] ?? ""} placeholder={field.placeholder} onChange={(event) => setSettings({ ...settings, [field.key]: event.target.value })} />
                            <p className="text-xs text-muted-foreground">{field.help}</p>
                        </div>
                    ))}
                    <div className="sm:col-span-2"><Button type="submit" disabled={busy}>Save page settings</Button></div>
                </form>
            </Section>
        </div>
    );
}
