"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { BOT_CALLS_PER_CALLER, BOT_MINUTES_A_DAY } from "@/lib/voice-bot-config";
import { Section } from "@/components/common/section";
import { FormField } from "@/components/common/form-field";
import { SaveBar } from "@/components/common/save-bar";
import { ErrorState } from "@/components/common/error-state";
import { TargetBar } from "@/components/targets/progress-bar";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";

type Minutes = { perDay: number; usedToday: number; runningToday: number };
export type BotMinutes = Minutes & { incoming: Minutes };
type Drafts = { OUT: string; IN: string };
type Errors = { OUT?: string; IN?: string };

const number = (value: number) => value.toLocaleString("en-IN", { maximumFractionDigits: 1 });
const RANGE = `${number(BOT_MINUTES_A_DAY.min)} to ${number(BOT_MINUTES_A_DAY.max)}`;

// What all bots of the workspace share (owner, 1 Jan 2027): the minutes they may talk in a day,
// one limit for the calls they make and one for the calls they answer.
export function LimitsPanel() {
    const [minutes, setMinutes] = useState<BotMinutes | null>(null);
    const [drafts, setDrafts] = useState<Drafts>({ OUT: "", IN: "" });
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const [errors, setErrors] = useState<Errors>({});

    const show = (next: BotMinutes) => { setMinutes(next); setDrafts({ OUT: String(next.perDay), IN: String(next.incoming.perDay) }); setErrors({}); };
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
    if (!minutes) return <div className="max-w-4xl" aria-busy="true"><Skeleton className="h-72" /></div>;

    const changed = { OUT: drafts.OUT !== String(minutes.perDay), IN: drafts.IN !== String(minutes.incoming.perDay) };
    const save = async () => {
        const problem = (direction: keyof Drafts) => {
            const perDay = Number(drafts[direction]);
            return changed[direction] && (!Number.isInteger(perDay) || perDay < BOT_MINUTES_A_DAY.min || perDay > BOT_MINUTES_A_DAY.max) ? `Enter a whole number from ${RANGE}.` : undefined;
        };
        const found = { OUT: problem("OUT"), IN: problem("IN") };
        setErrors(found);
        if (found.OUT || found.IN) return;
        setSaving(true);
        try {
            show(await apiFetch<BotMinutes>("/voice-bots/limits", { method: "PUT", body: JSON.stringify({ perDay: changed.OUT ? Number(drafts.OUT) : undefined, incomingPerDay: changed.IN ? Number(drafts.IN) : undefined }) }));
            toast.success("Bot minutes saved");
        } catch (caught: any) {
            const message = caught?.message || "The bot minutes couldn't be saved";
            setErrors(changed.OUT ? { OUT: message } : { IN: message });
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="max-w-4xl">
            <BotMinutesSection direction="OUT" minutes={minutes} draft={drafts.OUT} error={errors.OUT ?? null} onDraft={(value) => setDrafts((now) => ({ ...now, OUT: value }))} />
            <BotMinutesSection direction="IN" minutes={minutes.incoming} draft={drafts.IN} error={errors.IN ?? null} onDraft={(value) => setDrafts((now) => ({ ...now, IN: value }))} />
            <SaveBar dirty={changed.OUT || changed.IN} saving={saving} onSave={() => { void save(); }} onDiscard={() => show(minutes)} />
        </div>
    );
}

const SECTION = {
    OUT: {
        id: "bot-minutes", title: "Calls bots make", used: "Bot minutes used today",
        description: "Minutes a day for all bots together, test calls to your phone included.",
        atLimit: "At the limit, bots place no new calls until the next day. Waiting calls go out on the next calling day.",
    },
    IN: {
        id: "bot-minutes-incoming", title: "Calls bots answer", used: "Minutes of incoming calls used today",
        description: "Minutes a day for all bots together. They have nothing to do with the calls bots make.",
        atLimit: `At the limit, calls go to your people where the phone settings name one; other callers hear that nobody can take the call. One number reaches a bot for at most ${BOT_CALLS_PER_CALLER.shown.anHour} calls an hour and ${BOT_CALLS_PER_CALLER.shown.aDay} a day.`,
    },
};

export function BotMinutesSection({ direction, minutes, draft, error, onDraft }: { direction: keyof Drafts; minutes: Minutes; draft: string; error: string | null; onDraft: (value: string) => void }) {
    const section = SECTION[direction];
    const percent = Math.min(100, Math.round((minutes.usedToday / minutes.perDay) * 100));
    return (
        <Section layout="split" id={section.id} title={section.title} description={section.description}>
            <FormField id={`${section.id}-per-day`} label="Minutes a day" error={error} help={`From ${RANGE}. Admins are told at 80% and at the limit.`} className="max-w-96">
                <Input type="number" inputMode="numeric" min={BOT_MINUTES_A_DAY.min} max={BOT_MINUTES_A_DAY.max} step={1} className="w-28" value={draft} onChange={(event) => onDraft(event.target.value)} />
            </FormField>
            <div className="max-w-96 space-y-1.5">
                <div className="flex items-baseline justify-between gap-3 text-sm">
                    <span>Used today</span>
                    <span className="tabular-nums text-muted-foreground">{number(minutes.usedToday)} of {number(minutes.perDay)} minutes ({percent}%)</span>
                </div>
                <TargetBar share={percent} label={section.used} />
                {minutes.runningToday > 0 ? <p className="text-xs text-muted-foreground">Up to {number(minutes.runningToday)} more minutes are held for calls running now.</p> : null}
            </div>
            <p className="text-sm text-muted-foreground">{section.atLimit}</p>
        </Section>
    );
}
