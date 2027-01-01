"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { BOT_MINUTES_A_DAY } from "@/lib/voice-bot-config";
import { Section } from "@/components/common/section";
import { FormField } from "@/components/common/form-field";
import { SaveBar } from "@/components/common/save-bar";
import { ErrorState } from "@/components/common/error-state";
import { TargetBar } from "@/components/targets/progress-bar";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";

export type BotMinutes = { perDay: number; usedToday: number; runningToday: number };

const number = (value: number) => value.toLocaleString("en-IN", { maximumFractionDigits: 1 });
const RANGE = `${number(BOT_MINUTES_A_DAY.min)} to ${number(BOT_MINUTES_A_DAY.max)}`;

// What all bots of the workspace share (owner, 1 Jan 2027): the minutes they may talk in a day.
export function LimitsPanel() {
    const [minutes, setMinutes] = useState<BotMinutes | null>(null);
    const [draft, setDraft] = useState("");
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const show = (next: BotMinutes) => { setMinutes(next); setDraft(String(next.perDay)); setError(null); };
    const load = useCallback(async () => {
        setFailed(false);
        try {
            show(await apiFetch<BotMinutes>("/voice-bots/limits"));
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { load(); }, [load]);

    if (failed) return <ErrorState description="The limits couldn't be loaded." onRetry={load} />;
    if (!minutes) return <div className="max-w-4xl" aria-busy="true"><Skeleton className="h-36" /></div>;

    const save = async () => {
        const perDay = Number(draft);
        if (!Number.isInteger(perDay) || perDay < BOT_MINUTES_A_DAY.min || perDay > BOT_MINUTES_A_DAY.max) { setError(`Enter a whole number from ${RANGE}.`); return; }
        setSaving(true);
        try {
            show(await apiFetch<BotMinutes>("/voice-bots/limits", { method: "PUT", body: JSON.stringify({ perDay }) }));
            toast.success("Bot minutes saved");
        } catch (caught: any) {
            setError(caught?.message || "The bot minutes couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="max-w-4xl">
            <BotMinutesSection minutes={minutes} draft={draft} error={error} onDraft={setDraft} />
            <SaveBar dirty={draft !== String(minutes.perDay)} saving={saving} onSave={() => { void save(); }} onDiscard={() => show(minutes)} />
        </div>
    );
}

export function BotMinutesSection({ minutes, draft, error, onDraft }: { minutes: BotMinutes; draft: string; error: string | null; onDraft: (value: string) => void }) {
    const percent = Math.min(100, Math.round((minutes.usedToday / minutes.perDay) * 100));
    return (
        <Section layout="split" id="bot-minutes" title="Bot minutes a day" description="How long all bots together may talk in a day: calls they make, calls they answer and test calls to your phone.">
            <FormField id="bot-minutes-per-day" label="Minutes" error={error} help={`From ${RANGE}. Admins are told at 80% and at the limit.`} className="max-w-96">
                <Input type="number" inputMode="numeric" min={BOT_MINUTES_A_DAY.min} max={BOT_MINUTES_A_DAY.max} step={1} className="w-28" value={draft} onChange={(event) => onDraft(event.target.value)} />
            </FormField>
            <div className="max-w-96 space-y-1.5">
                <div className="flex items-baseline justify-between gap-3 text-sm">
                    <span>Used today</span>
                    <span className="tabular-nums text-muted-foreground">{number(minutes.usedToday)} of {number(minutes.perDay)} minutes ({percent}%)</span>
                </div>
                <TargetBar share={percent} label="Bot minutes used today" />
                {minutes.runningToday > 0 ? <p className="text-xs text-muted-foreground">Up to {number(minutes.runningToday)} more minutes are held for calls running now.</p> : null}
            </div>
            <p className="text-sm text-muted-foreground">At the limit, bots place no new calls until the next day. Waiting calls go out on the next calling day. Incoming calls are still answered.</p>
        </Section>
    );
}
