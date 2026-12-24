"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { getDisplaySettings } from "@/lib/date-format";
import { PageHeader } from "@/components/layout/page-header";
import { Section } from "@/components/common/section";
import { SaveBar } from "@/components/common/save-bar";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ErrorState } from "@/components/common/error-state";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { differs, UnsavedGuard } from "../../components/unsaved-guard";

type Channel = "EMAIL" | "SMS" | "WHATSAPP";
type ExclusionWindow = { startDate: string; endDate: string; reason: string };

// Numbers are kept as text while editing so an empty field means "no limit".
type Draft = {
    daily: string;
    weekly: string;
    monthly: string;
    channelCaps: Record<Channel, string>;
    windows: ExclusionWindow[];
};

const CHANNELS: Array<{ value: Channel; label: string }> = [
    { value: "EMAIL", label: "Email" },
    { value: "SMS", label: "SMS" },
    { value: "WHATSAPP", label: "WhatsApp" },
];

const CAPS: Array<{ key: "daily" | "weekly" | "monthly"; label: string; help: string }> = [
    { key: "daily", label: "Per day", help: "Last 24 hours" },
    { key: "weekly", label: "Per week", help: "Last 7 days" },
    { key: "monthly", label: "Per month", help: "Last 30 days" },
];

function toText(value: unknown) {
    const number = Number(value);
    return value === null || value === undefined || value === "" || !Number.isFinite(number) || number <= 0 ? "" : String(number);
}

function fromSettings(data: any): Draft {
    const caps = data?.channelCaps && typeof data.channelCaps === "object" ? data.channelCaps : {};
    const windows = Array.isArray(data?.exclusionWindows) ? data.exclusionWindows : [];
    return {
        daily: toText(data?.dailyCapPerContact),
        weekly: toText(data?.weeklyCapPerContact),
        monthly: toText(data?.monthlyCapPerContact),
        channelCaps: { EMAIL: toText(caps.EMAIL), SMS: toText(caps.SMS), WHATSAPP: toText(caps.WHATSAPP) },
        windows: windows.map((window: any) => ({ startDate: String(window?.startDate ?? ""), endDate: String(window?.endDate ?? ""), reason: String(window?.reason ?? "") })),
    };
}

function capError(text: string) {
    if (!text.trim()) return null;
    const number = Number(text);
    return Number.isInteger(number) && number > 0 ? null : "Use a whole number above 0, or leave it empty.";
}

const WHAT_IS_LIMITED = "Limits apply to Marketing campaigns (email, WhatsApp, SMS), journeys and automations: messages over a limit are held back and logged. Email campaigns in Communications aren't counted or limited here; they have their own recipient cap and budget. Transactional messages are never limited.";

/** A stored day ("2027-03-12") in words, without moving it into another time zone. */
function dayText(day: string) {
    const date = new Date(`${day}T00:00:00Z`);
    return Number.isNaN(date.getTime()) ? day : date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

// Settings › Messaging & AI › Sending limits ("Frequency limits" until 24 Dec 2026; the old address
// redirects). UI/UX plan decision 33: how many marketing
// messages one person can get, and dates when no marketing goes out. Only Marketing › Campaigns
// (email, WhatsApp, SMS, journeys) and automation sends count and are held back; transactional
// messages (password resets, case replies, scheduled reports) are never limited. MF-02 (owner, 21 Dec
// 2026): Communications email campaigns don't use these limits (they have their own recipient cap
// and budget), and the page says so.
// Settings standard (24 Dec 2026): short number boxes, three on a line; the no-marketing dates are plain
// rows, and adding or changing one opens a window. Everything is still saved together with the save bar.
export default function SendingLimitsPage() {
    // MF-01 (owner, 21 Dec 2026): no-marketing dates run in the workspace time zone.
    const timeZoneLabel = getDisplaySettings().timezone;
    const marketingEnabled = useModuleEnabled("MARKETING");
    const [saved, setSaved] = useState<Draft | null>(null);
    const [draft, setDraft] = useState<Draft | null>(null);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const [showErrors, setShowErrors] = useState(false);
    // The dates window: the row being changed (its place in the list, or "new") and what is typed in it.
    const [editingWindow, setEditingWindow] = useState<{ index: number | "new"; value: ExclusionWindow; error: string | null } | null>(null);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            const next = fromSettings(await apiFetch<any>("/marketing/fatigue-settings"));
            setSaved(next);
            setDraft(next);
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { if (marketingEnabled) load(); }, [marketingEnabled, load]);

    if (!marketingEnabled) {
        // UI audit 2026-12-16 (MF-03): Settings › Modules is a link; X-03 the standard page wrapper.
        return <div className="min-w-0 space-y-4"><PageHeader title="Sending limits" /><ErrorState kind="module" description="Sending limits apply to Marketing campaigns, journeys and automations. Turn on the Marketing module in Settings › Modules to use them." action={<Button asChild variant="outline"><Link href="/dashboard/settings/workspace/modules">Open Settings › Modules</Link></Button>} /></div>;
    }
    if (failed) {
        return <div className="min-w-0 space-y-4"><PageHeader title="Sending limits" /><ErrorState description="The sending limits couldn't be loaded." onRetry={load} /></div>;
    }

    const dirty = !!saved && !!draft && JSON.stringify(saved) !== JSON.stringify(draft);
    const update = (patch: Partial<Draft>) => setDraft((current) => (current ? { ...current, ...patch } : current));

    const windowError = (window: ExclusionWindow) => {
        if (!window.startDate || !window.endDate) return "Choose a start and an end date.";
        if (window.endDate < window.startDate) return "The end date must be on or after the start date.";
        return null;
    };

    const errors = draft ? {
        daily: capError(draft.daily),
        weekly: capError(draft.weekly),
        monthly: capError(draft.monthly),
        EMAIL: capError(draft.channelCaps.EMAIL),
        SMS: capError(draft.channelCaps.SMS),
        WHATSAPP: capError(draft.channelCaps.WHATSAPP),
        windows: draft.windows.map(windowError),
    } : null;
    const saveWindow = () => {
        if (!editingWindow || !draft) return;
        const error = windowError(editingWindow.value);
        if (error) { setEditingWindow({ ...editingWindow, error }); return; }
        const value = { ...editingWindow.value, reason: editingWindow.value.reason.trim() };
        update({ windows: editingWindow.index === "new" ? [...draft.windows, value] : draft.windows.map((window, i) => (i === editingWindow.index ? value : window)) });
        setEditingWindow(null);
    };

    const hasErrors = !!errors && (Object.entries(errors).some(([key, value]) => key !== "windows" && !!value) || errors.windows.some(Boolean));
    const visible = (message: string | null | undefined) => (showErrors ? message ?? null : null);

    const save = async () => {
        if (!draft) return;
        if (hasErrors) { setShowErrors(true); return; }
        setSaving(true);
        try {
            const toNumber = (text: string) => (text.trim() ? Number(text) : null);
            const channelCaps: Record<string, number> = {};
            for (const { value } of CHANNELS) {
                const cap = toNumber(draft.channelCaps[value]);
                if (cap) channelCaps[value] = cap;
            }
            const body = {
                dailyCapPerContact: toNumber(draft.daily),
                weeklyCapPerContact: toNumber(draft.weekly),
                monthlyCapPerContact: toNumber(draft.monthly),
                channelCaps,
                exclusionWindows: draft.windows.map((window) => ({ startDate: window.startDate, endDate: window.endDate, ...(window.reason.trim() ? { reason: window.reason.trim() } : {}) })),
            };
            const next = fromSettings(await apiFetch<any>("/marketing/fatigue-settings", { method: "PUT", body: JSON.stringify(body) }));
            setSaved(next);
            setDraft(next);
            setShowErrors(false);
            toast.success("Sending limits saved");
        } catch (caught: any) {
            toast.error(caught?.message || "The sending limits couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Sending limits" description="Stop people getting too many marketing messages." />
            {!draft || !errors ? (
                <div className="space-y-3" role="status" aria-busy="true"><span className="sr-only">Loading</span><Skeleton className="h-32" /><Skeleton className="h-32" /></div>
            ) : (
                <>
                    <p className="text-sm text-muted-foreground">{WHAT_IS_LIMITED}</p>
                    <Section layout="split" id="per-person" title="Messages per person" description="Across all channels. Leave a field empty for no limit.">
                        <div className="flex flex-wrap gap-x-6 gap-y-3">
                            {CAPS.map(({ key, label, help }) => {
                                const error = visible(errors[key]);
                                return (
                                    <div key={key} className="w-32 space-y-1.5">
                                        <Label htmlFor={`cap-${key}`}>{label}</Label>
                                        <Input
                                            id={`cap-${key}`}
                                            type="number"
                                            inputMode="numeric"
                                            min={1}
                                            step={1}
                                            placeholder="No limit"
                                            value={draft[key]}
                                            onChange={(event) => update({ [key]: event.target.value } as Partial<Draft>)}
                                            aria-invalid={!!error || undefined}
                                            aria-describedby={error ? `cap-${key}-error` : `cap-${key}-help`}
                                        />
                                        {error ? <p id={`cap-${key}-error`} className="text-sm text-destructive">{error}</p> : <p id={`cap-${key}-help`} className="text-xs text-muted-foreground">{help}</p>}
                                    </div>
                                );
                            })}
                        </div>
                    </Section>

                    <Section layout="split" id="per-channel" title="Daily limit per channel" description="The most messages one person can get on a channel in 24 hours. Leave empty for no limit.">
                        <div className="flex flex-wrap gap-x-6 gap-y-3">
                            {CHANNELS.map(({ value, label }) => {
                                const error = visible(errors[value]);
                                return (
                                    <div key={value} className="w-32 space-y-1.5">
                                        <Label htmlFor={`channel-cap-${value}`}>{label}</Label>
                                        <Input
                                            id={`channel-cap-${value}`}
                                            type="number"
                                            inputMode="numeric"
                                            min={1}
                                            step={1}
                                            placeholder="No limit"
                                            value={draft.channelCaps[value]}
                                            onChange={(event) => update({ channelCaps: { ...draft.channelCaps, [value]: event.target.value } })}
                                            aria-invalid={!!error || undefined}
                                            aria-describedby={error ? `channel-cap-${value}-error` : undefined}
                                        />
                                        {error ? <p id={`channel-cap-${value}-error`} className="text-sm text-destructive">{error}</p> : null}
                                    </div>
                                );
                            })}
                        </div>
                    </Section>

                    <Section
                        layout="split"
                        id="quiet-dates"
                        title="No-marketing dates"
                        description={`No Marketing campaign, journey or automation messages are sent on these dates, for example during exams or a holiday. Email campaigns in Communications still send. Each date runs midnight to midnight in the workspace time zone (${timeZoneLabel}).`}
                    >
                        {draft.windows.length === 0 ? <p className="text-sm text-muted-foreground">No dates set. Marketing can go out on any day.</p> : (
                            <ul className="max-w-2xl divide-y border-y" aria-label="No-marketing dates">
                                {draft.windows.map((window, index) => {
                                    const error = visible(errors.windows[index]);
                                    const range = window.startDate && window.endDate ? (window.startDate === window.endDate ? dayText(window.startDate) : `${dayText(window.startDate)} to ${dayText(window.endDate)}`) : "Dates not set";
                                    return (
                                        <li key={index} className="flex min-h-9 min-w-0 flex-wrap items-center justify-between gap-x-3 py-1 text-sm">
                                            <span className="min-w-0 break-words"><span className="font-medium">{range}</span>{window.reason ? <span className="text-muted-foreground"> · {window.reason}</span> : null}{error ? <span className="block text-sm text-destructive">{error}</span> : null}</span>
                                            <span className="flex items-center gap-1">
                                                <Button variant="outline" size="xs" aria-label={`Change the dates ${range}`} onClick={() => setEditingWindow({ index, value: window, error: null })}>Edit</Button>
                                                <Button variant="ghost" size="xs" aria-label={`Remove the dates ${range}`} onClick={() => update({ windows: draft.windows.filter((_, i) => i !== index) })}>Remove</Button>
                                            </span>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                        <Button variant="outline" size="sm" onClick={() => setEditingWindow({ index: "new", value: { startDate: "", endDate: "", reason: "" }, error: null })}>
                            <Plus className="size-4" />Add dates
                        </Button>
                    </Section>

                    <SaveBar dirty={dirty} saving={saving} onSave={save} onDiscard={() => { if (saved) setDraft(saved); setShowErrors(false); }} />

                    <StandardDialog open={!!editingWindow} onClose={() => setEditingWindow(null)} maxWidth="xs" title={editingWindow?.index === "new" ? "Add no-marketing dates" : "Change no-marketing dates"}
                        subtitle="One day or a run of days. Use Save changes on the page to keep them."
                        actions={<><Button variant="outline" onClick={() => setEditingWindow(null)}>Cancel</Button><Button onClick={saveWindow}>{editingWindow?.index === "new" ? "Add dates" : "Done"}</Button></>}>
                        {editingWindow ? (
                            <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); saveWindow(); }}>
                                <UnsavedGuard dirty={differs(editingWindow.value, editingWindow.index === "new" ? { startDate: "", endDate: "", reason: "" } : draft.windows[editingWindow.index])} />
                                <div className="flex flex-wrap gap-3">
                                    <div className="space-y-1.5">
                                        <Label htmlFor="window-start">From</Label>
                                        <Input id="window-start" type="date" className="w-40" value={editingWindow.value.startDate} onChange={(event) => setEditingWindow({ ...editingWindow, error: null, value: { ...editingWindow.value, startDate: event.target.value } })} aria-invalid={!!editingWindow.error || undefined} aria-describedby={editingWindow.error ? "window-error" : undefined} />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label htmlFor="window-end">To</Label>
                                        <Input id="window-end" type="date" className="w-40" value={editingWindow.value.endDate} onChange={(event) => setEditingWindow({ ...editingWindow, error: null, value: { ...editingWindow.value, endDate: event.target.value } })} aria-invalid={!!editingWindow.error || undefined} aria-describedby={editingWindow.error ? "window-error" : undefined} />
                                    </div>
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="window-reason">Reason (optional)</Label>
                                    <Input id="window-reason" value={editingWindow.value.reason} placeholder="Exam week" onChange={(event) => setEditingWindow({ ...editingWindow, value: { ...editingWindow.value, reason: event.target.value } })} />
                                </div>
                                {editingWindow.error ? <p id="window-error" role="alert" className="text-sm text-destructive">{editingWindow.error}</p> : null}
                            </form>
                        ) : null}
                    </StandardDialog>
                </>
            )}
        </div>
    );
}
