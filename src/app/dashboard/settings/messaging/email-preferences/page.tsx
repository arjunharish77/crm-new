"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { Section } from "@/components/common/section";
import { ErrorState } from "@/components/common/error-state";
import { useAskText } from "@/components/common/dialogs-provider";
import { StatusBadge } from "@/components/common/status-badge";
import { formatWorkspaceDate } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { afterSectionSave, sectionSaveBody } from "@/lib/communication-preferences/section-save";

// Settings › Messaging & AI › Email preferences (Communications P2 WP-H, simplified by the owner decision
// of 14 Dec 2026: do-not-contact flags replace per-purpose consent for sending). The workspace postal
// address (printed in marketing footers; WP-J refuses block templates without it), the public preference
// page's links (input I6) and the suppression list (addresses masked). Every change is audited.
// The consent purposes admin is no longer shown: purposes no longer decide who can be emailed (the lead's
// Do not Email flag and the suppression list do). Its API and tables stay (P2 WP-H report; DNC report).
// UI audit 2026-12-16: MP-02 the consent policy version field is no longer shown (its stored value is kept
// and saved back unchanged), MP-03 long addresses wrap, MP-04 workspace date format, MP-05 the standard
// page wrapper and StatusBadge.

type Settings = { displayName: string | null; privacyPolicyUrl: string | null; acceptableUseUrl: string | null; supportEmail: string | null; supportUrl: string | null; policyVersion: string | null; postalAddress: string | null };
type Suppression = { id: string; address: string; reason: string; source: string; note: string | null; expiresAt: string | null; createdAt: string; revokedAt: string | null; revokeReason: string | null };

const REASON_LABEL: Record<string, string> = { HARD_BOUNCE: "Hard bounce", COMPLAINT: "Complaint", MANUAL: "Manual", UNSUBSCRIBE: "Unsubscribed" };
const SETTINGS_FIELDS: Array<{ key: Exclude<keyof Settings, "postalAddress" | "policyVersion">; label: string; placeholder: string; help: string }> = [
    { key: "displayName", label: "Sender name on the page", placeholder: "Your workspace name", help: "Leave empty to use the workspace name." },
    { key: "privacyPolicyUrl", label: "Privacy policy link", placeholder: "https://…", help: "Shown at the bottom of the page. Not shown when empty." },
    { key: "acceptableUseUrl", label: "Acceptable use link", placeholder: "https://…", help: "Not shown when empty." },
    { key: "supportEmail", label: "Support email", placeholder: "help@example.com", help: "For questions about emails." },
    { key: "supportUrl", label: "Help page link", placeholder: "https://…", help: "Not shown when empty." },
];

export default function EmailPreferencesPage() {
    const askText = useAskText();
    const [settings, setSettings] = useState<Settings | null>(null);
    const [savedSettings, setSavedSettings] = useState<Settings | null>(null);
    const [suppressions, setSuppressions] = useState<Suppression[] | null>(null);
    const [nextCursor, setNextCursor] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(false);
    const [newSuppression, setNewSuppression] = useState({ address: "", note: "" });
    const [search, setSearch] = useState("");

    const loadSuppressions = useCallback(async (cursor?: string | null, address?: string) => {
        const body = { state: "ALL", ...(cursor ? { cursor } : {}), ...(address ? { address } : {}) };
        const page = await apiFetch<{ rows: Suppression[]; nextCursor: string | null }>("/communications/preferences/suppressions/search", { method: "POST", body: JSON.stringify(body) });
        setSuppressions((current) => (cursor && current ? [...current, ...page.rows] : page.rows));
        setNextCursor(page.nextCursor);
    }, []);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            const loaded = await apiFetch<Settings>("/communications/preferences/settings");
            setSettings(loaded);
            setSavedSettings(loaded);
            await loadSuppressions(null);
        } catch {
            setFailed(true);
        }
    }, [loadSuppressions]);
    useEffect(() => { void load(); }, [load]);

    const run = async (work: () => Promise<unknown>, success: string) => {
        setBusy(true);
        try {
            await work();
            toast.success(success);
            await load();
            return true;
        } catch (caught: any) {
            toast.error(caught?.message || "That couldn't be saved");
            return false;
        } finally {
            setBusy(false);
        }
    };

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

    const header = <PageHeader title="Email preferences" description="Your postal address for marketing emails, the page people use to unsubscribe, and the addresses nobody can email." />;
    if (failed) return <div className="min-w-0 space-y-4">{header}<ErrorState description="Email preferences couldn't be loaded." onRetry={load} /></div>;
    if (!settings || !suppressions) {
        return <div className="min-w-0 space-y-4">{header}<div className="space-y-3" role="status" aria-busy="true"><span className="sr-only">Loading</span><Skeleton className="h-40" /><Skeleton className="h-40" /></div></div>;
    }

    const revoke = async (row: Suppression) => {
        const reason = await askText({ title: `Lift the suppression for ${row.address}?`, description: row.reason === "HARD_BOUNCE" || row.reason === "COMPLAINT" ? "This address bounced or complained. Only lift it if you know the problem is fixed." : undefined, label: "Reason (kept in the audit history)", confirmLabel: "Lift suppression", required: true, destructive: true, validate: (value) => (value.trim().length < 3 ? "Give a reason." : null) });
        if (reason === null) return;
        await run(() => apiFetch(`/communications/preferences/suppressions/${encodeURIComponent(row.id)}/revoke`, { method: "POST", body: JSON.stringify({ reason }) }), "Suppression lifted");
    };

    return (
        <div className="min-w-0 space-y-4">
            {header}

            <Section layout="split" id="postal-address" title="Postal address" description="Printed at the bottom of marketing emails. Emails built with the template builder can't be sent until it is set.">
                <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void saveSection("postal"); }}>
                    <Label htmlFor="setting-postalAddress">Workspace postal address</Label>
                    <Textarea id="setting-postalAddress" rows={3} maxLength={500} value={settings.postalAddress ?? ""} placeholder={"Building, street\nCity, postcode\nCountry"} onChange={(event) => setSettings({ ...settings, postalAddress: event.target.value })} />
                    <p className="text-xs text-muted-foreground">5 to 500 characters. Who can be emailed is decided by each lead&apos;s Do not Email flag and the suppression list below.</p>
                    <Button type="submit" disabled={busy}>Save postal address</Button>
                </form>
            </Section>

            <Section layout="split" id="page" title="Preference page" description="The page people reach from the unsubscribe link in your emails. Unsubscribing there turns on Do not Email for every lead with that address. It works without signing in and shows only these links, the sender name and a masked address.">
                <form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void saveSection("page"); }}>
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

            <Section layout="split" id="suppressions" title="Suppression list" description="Addresses that get no email from this workspace: bounces, complaints, unsubscribes and ones you add. Lifting one is recorded; nothing is deleted.">
                <form className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end" onSubmit={(event) => { event.preventDefault(); void run(() => apiFetch("/communications/preferences/suppressions", { method: "POST", body: JSON.stringify({ address: newSuppression.address, note: newSuppression.note || undefined }) }), "Address suppressed").then((ok) => ok && setNewSuppression({ address: "", note: "" })); }}>
                    <div className="space-y-1"><Label htmlFor="suppress-address">Email address</Label><Input id="suppress-address" type="email" autoComplete="off" value={newSuppression.address} onChange={(event) => setNewSuppression({ ...newSuppression, address: event.target.value })} /></div>
                    <div className="space-y-1"><Label htmlFor="suppress-note">Note (optional)</Label><Input id="suppress-note" value={newSuppression.note} onChange={(event) => setNewSuppression({ ...newSuppression, note: event.target.value })} /></div>
                    <Button type="submit" disabled={busy || !newSuppression.address.trim()}>Suppress</Button>
                </form>
                <form className="mt-3 flex gap-2" onSubmit={(event) => { event.preventDefault(); void loadSuppressions(null, search.trim() || undefined).catch((caught: any) => toast.error(caught?.message || "Search failed")); }}>
                    <Input aria-label="Find an exact address" placeholder="Find an exact address" type="email" autoComplete="off" value={search} onChange={(event) => setSearch(event.target.value)} />
                    <Button type="submit" variant="outline">Find</Button>
                </form>
                {suppressions.length === 0 ? (
                    <p className="mt-3 text-sm text-muted-foreground">No suppressed addresses.</p>
                ) : (
                    <ul className="mt-3 divide-y rounded-md border text-sm">
                        {suppressions.map((row) => (
                            <li key={row.id} className="flex flex-col gap-1 p-3 sm:flex-row sm:items-center sm:justify-between">
                                <div className="min-w-0">
                                    <span className="break-all font-mono">{row.address}</span>{" "}
                                    <StatusBadge tone={row.revokedAt ? "neutral" : row.reason === "HARD_BOUNCE" || row.reason === "COMPLAINT" ? "danger" : "warning"} label={`${REASON_LABEL[row.reason] ?? row.reason}${row.revokedAt ? " (lifted)" : ""}`} />
                                    <p className="break-words text-xs text-muted-foreground">
                                        {formatWorkspaceDate(row.createdAt)}{row.note ? ` · ${row.note}` : ""}{row.expiresAt ? ` · ends ${formatWorkspaceDate(row.expiresAt)}` : ""}
                                        {row.revokedAt ? ` · lifted ${formatWorkspaceDate(row.revokedAt)}: ${row.revokeReason ?? ""}` : ""}
                                    </p>
                                </div>
                                {!row.revokedAt ? <Button size="sm" variant="outline" disabled={busy} onClick={() => revoke(row)}>Lift…</Button> : null}
                            </li>
                        ))}
                    </ul>
                )}
                {nextCursor ? <Button className="mt-2" variant="outline" size="sm" onClick={() => void loadSuppressions(nextCursor, search.trim() || undefined)}>Show more</Button> : null}
            </Section>
        </div>
    );
}
