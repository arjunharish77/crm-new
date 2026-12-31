"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { savePersonalizationCache } from "@/lib/personalization-cache";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ColorThemePicker } from "@/components/settings/color-theme-picker";
import { ModeToggle } from "@/components/settings/mode-toggle";
import { DeviceAlerts } from "@/components/alerts/device-alerts";
import { useConfirm } from "@/components/common/dialogs-provider";
import { Section } from "@/components/common/section";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";

// Destinations for the default landing page and pinned items (the main navigation's pages).
export const PERSONALIZABLE_MODULES: Array<{ href: string; label: string }> = [
    { href: "/dashboard", label: "Dashboard" },
    { href: "/dashboard/tasks", label: "Tasks" },
    { href: "/dashboard/activities", label: "Activities" },
    { href: "/dashboard/leads", label: "Leads" },
    { href: "/dashboard/opportunities", label: "Opportunities" },
    { href: "/dashboard/lists", label: "Lists" },
    { href: "/dashboard/views", label: "Views" },
    { href: "/dashboard/cases", label: "Cases" },
    { href: "/dashboard/call-center", label: "Call center" },
    { href: "/dashboard/communications/campaigns", label: "Campaigns" },
    { href: "/dashboard/marketing", label: "Journeys & costs" },
    { href: "/dashboard/forms", label: "Forms" },
    { href: "/dashboard/automations-v2", label: "Automations" },
    { href: "/dashboard/reports", label: "Reports" },
    { href: "/dashboard/leaderboard", label: "Leaderboard" },
    { href: "/dashboard/payouts", label: "Payouts" },
];

export const MUTABLE_NOTIFICATION_CATEGORIES: Array<{ value: string; label: string }> = [
    { value: "TASKS", label: "Task reminders and SLA alerts" },
    { value: "MENTIONS", label: "Notes that mention me" },
    { value: "REASSIGNMENT", label: "Records reassigned to or from me" },
    { value: "CASES", label: "Case updates" },
    { value: "TICKETS", label: "Internal ticket updates" },
    { value: "APPLICATIONS", label: "Application document reminders" },
    { value: "PORTALS", label: "Portals: what people send, ask and pay" },
    { value: "CAPTURES", label: "Leads that come in again" },
    { value: "VIEWS", label: "Activity on shared views" },
    { value: "NBA", label: "Recommended actions waiting for approval" },
    { value: "TARGETS", label: "Targets I reached" },
    { value: "INTEGRATIONS", label: "Integration and webhook failures" },
    { value: "MARKETING", label: "Marketing journey alerts" },
    { value: "REPORTS", label: "Scheduled report failures" },
    { value: "CALLS", label: "Incoming calls" },
    { value: "COMMUNICATIONS", label: "Bounced, failed or spam-reported emails I sent; low email credits" },
];

const TIME_ZONES = [
    ["Asia/Kolkata", "Kolkata"],
    ["America/New_York", "Eastern (US & Canada)"],
    ["America/Chicago", "Central (US & Canada)"],
    ["America/Denver", "Mountain (US & Canada)"],
    ["America/Los_Angeles", "Pacific (US & Canada)"],
    ["Europe/London", "London"],
    ["Europe/Paris", "Paris"],
    ["Asia/Tokyo", "Tokyo"],
] as const;

type Prefs = {
    pinnedModules: string[];
    defaultLandingPage: string;
    density: "compact" | "comfortable" | "";
    mutedCategories: string[];
    timezoneOverride: string;
};

const EMPTY: Prefs = { pinnedModules: [], defaultLandingPage: "", density: "", mutedCategories: [], timezoneOverride: "" };

// The signed-in user's own preferences (/api/settings/personalization, per user). Each control
// saves as soon as it changes and says so; a failed save puts the old value back.
function usePersonalization() {
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);
    const [prefs, setPrefs] = useState<Prefs>(EMPTY);

    const load = useCallback(() => {
        setLoading(true);
        setFailed(false);
        apiFetch<any>("/settings/personalization")
            .then((data) => setPrefs({
                pinnedModules: Array.isArray(data?.pinnedModules) ? data.pinnedModules : [],
                defaultLandingPage: data?.defaultLandingPage || "",
                density: data?.density || "",
                mutedCategories: Array.isArray(data?.notifications?.mutedCategories) ? data.notifications.mutedCategories : [],
                timezoneOverride: data?.timezoneOverride || "",
            }))
            .catch(() => setFailed(true))
            .finally(() => setLoading(false));
    }, []);
    useEffect(load, [load]);

    const save = async (next: Partial<Prefs>, body: Record<string, unknown>) => {
        const previous = prefs;
        setPrefs((current) => ({ ...current, ...next }));
        try {
            const updated = await apiFetch("/settings/personalization", { method: "PATCH", body: JSON.stringify(body) });
            if (updated) savePersonalizationCache(updated);
            toast.success("Saved", { duration: 1500 });
        } catch {
            setPrefs(previous);
            toast.error("That change couldn't be saved");
        }
    };

    return { loading, failed, prefs, setPrefs, save, reload: load };
}

// Mode and accent colour. Shown in My account › Preferences and in Settings › Appearance, where
// people look for it (it stays a personal, per-browser choice either way). Both places draw this
// same block, so they always look the same.
export function AppearanceSection() {
    return (
        <>
            <Section layout="split" title="Mode" description="Light, dark, or the same as your device. Applies on this browser.">
                <ModeToggle />
            </Section>
            <Section layout="split" title="Accent colour" description="The colour of buttons, links and what is selected. Applies on this browser.">
                <ColorThemePicker />
            </Section>
        </>
    );
}

// My account › Preferences: three topics, one at a time (?section=appearance, navigation or time-zone).
export function PreferencesPanel() {
    const confirm = useConfirm();
    const { loading, failed, prefs, setPrefs, save, reload } = usePersonalization();

    const resetToDefaults = async () => {
        const ok = await confirm({
            title: "Reset your preferences?",
            description: "Your landing page, pinned items, density, time zone, notification choices, and the column, view and layout choices you made in each list go back to the workspace defaults.",
            confirmLabel: "Reset preferences",
            destructive: true,
        });
        if (!ok) return;
        try {
            const updated = await apiFetch("/settings/personalization", {
                method: "PATCH",
                body: JSON.stringify({ pinnedModules: null, defaultLandingPage: null, density: null, notifications: null, timezoneOverride: null, currencyOverride: null, tables: null, viewModes: null, layoutModes: null }),
            });
            savePersonalizationCache(updated);
            setPrefs(EMPTY);
            toast.success("Preferences reset");
        } catch {
            toast.error("Your preferences couldn't be reset");
        }
    };

    const header = (
        <PageHeader
            title="Preferences"
            description="How the app looks and behaves for you. Changes save straight away."
            secondaryActions={failed ? undefined : <Button type="button" variant="outline" onClick={resetToDefaults} disabled={loading}><RotateCcw className="size-4" />Reset preferences</Button>}
        />
    );

    if (failed) {
        return <>{header}<p role="alert" className="text-sm text-destructive">Your preferences couldn&apos;t be loaded. <button type="button" className="underline" onClick={reload}>Try again</button></p></>;
    }

    const appearance = (
        <>
            <AppearanceSection />
            <Section layout="split" title="Table rows" description="For lists where you haven't chosen a row height yourself.">
                <Select value={prefs.density || "compact"} disabled={loading} onValueChange={(value) => save({ density: value as Prefs["density"] }, { density: value })}>
                    <SelectTrigger id="pref-density" aria-label="Table rows" className="w-64 max-w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="comfortable">Comfortable</SelectItem>
                        <SelectItem value="compact">Compact</SelectItem>
                    </SelectContent>
                </Select>
            </Section>
        </>
    );

    const navigation = (
        <>
            <Section layout="split" title="Start page" description="Where you land after signing in.">
                <Select value={prefs.defaultLandingPage || "__default__"} disabled={loading} onValueChange={(value) => { const next = value === "__default__" ? "" : value; save({ defaultLandingPage: next }, { defaultLandingPage: next || null }); }}>
                    <SelectTrigger id="pref-landing" aria-label="Start page" className="w-64 max-w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="__default__">Dashboard (default)</SelectItem>
                        {PERSONALIZABLE_MODULES.filter((item) => item.href !== "/dashboard").map((item) => <SelectItem key={item.href} value={item.href}>{item.label}</SelectItem>)}
                    </SelectContent>
                </Select>
            </Section>
            <Section layout="split" title="Pinned items" description="Shown at the top of the menu.">
                <fieldset>
                    <legend className="sr-only">Pinned items</legend>
                    <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 lg:grid-cols-4">
                        {PERSONALIZABLE_MODULES.map((item) => (
                            <label key={item.href} className="flex items-center gap-2 text-sm">
                                <Checkbox
                                    checked={prefs.pinnedModules.includes(item.href)}
                                    disabled={loading}
                                    onCheckedChange={(checked) => {
                                        const next = checked ? [...new Set([...prefs.pinnedModules, item.href])] : prefs.pinnedModules.filter((href) => href !== item.href);
                                        save({ pinnedModules: next }, { pinnedModules: next });
                                    }}
                                />
                                {item.label}
                            </label>
                        ))}
                    </div>
                </fieldset>
            </Section>
        </>
    );

    const timeZone = (
        <Section layout="split" title="Time zone" description="Your workspace's time zone applies unless you choose your own here. Amounts always show in the workspace's currency.">
            <Select value={prefs.timezoneOverride || "__default__"} disabled={loading} onValueChange={(value) => { const next = value === "__default__" ? "" : value; save({ timezoneOverride: next }, { timezoneOverride: next || null }); }}>
                <SelectTrigger id="pref-timezone" aria-label="Time zone" className="w-64 max-w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                    <SelectItem value="__default__">Workspace default</SelectItem>
                    {TIME_ZONES.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                </SelectContent>
            </Select>
        </Section>
    );

    return (
        <>
            {header}
            <SettingsSections
                label="Preferences"
                sections={[
                    { id: "appearance", label: "Appearance", content: appearance },
                    { id: "navigation", label: "Start page and menu", content: navigation },
                    { id: "time-zone", label: "Time zone", content: timeZone },
                ]}
            />
        </>
    );
}

export function NotificationsPanel() {
    const { loading, failed, prefs, save, reload } = usePersonalization();
    if (failed) {
        return <p role="alert" className="text-sm text-destructive">Your notification choices couldn&apos;t be loaded. <button type="button" className="underline" onClick={reload}>Try again</button></p>;
    }
    return (
        <div className="space-y-3">
            <Section layout="split" title="What to notify me about" description="Turn off the kinds of notification you don't need. Security notices, such as an unusual sign-in, always arrive.">
                <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
                    {MUTABLE_NOTIFICATION_CATEGORIES.map((category) => (
                        <label key={category.value} className="flex items-center gap-2 text-sm">
                            <Checkbox
                                checked={!prefs.mutedCategories.includes(category.value)}
                                disabled={loading}
                                onCheckedChange={(checked) => {
                                    const next = checked ? prefs.mutedCategories.filter((value) => value !== category.value) : [...new Set([...prefs.mutedCategories, category.value])];
                                    save({ mutedCategories: next }, { notifications: { mutedCategories: next } });
                                }}
                            />
                            {category.label}
                        </label>
                    ))}
                </div>
            </Section>
            <DeviceAlerts />
            <p className="text-sm text-muted-foreground">See everything you&apos;ve been sent on the <Link href="/dashboard/notifications" className="text-primary hover:underline">notifications page</Link>.</p>
        </div>
    );
}
