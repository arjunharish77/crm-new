"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { SaveBar } from "@/components/common/save-bar";
import { Section } from "@/components/common/section";
import { ChoiceList } from "@/components/targets/choice-list";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import { MOST_A_DAY, type EntryLimits } from "@/lib/entry-hold";
import { PHONE_COUNTRIES } from "@/lib/phone-client";

const PATH = "/settings/security/held-contact/limits";
type Draft = { messages: string; calls: string; countries: string[] };
const draftOf = (limits: EntryLimits): Draft => ({ messages: String(limits.messagesPerDay), calls: String(limits.callsPerDay), countries: limits.codeCountries });
const problemOf = (text: string) => (/^\d{1,6}$/.test(text.trim()) && Number(text) <= MOST_A_DAY ? "" : `Enter a whole number from 0 to ${MOST_A_DAY.toLocaleString("en-IN")}.`);

/** The two daily numbers with today's use, and the countries that get codes by SMS and WhatsApp. */
export function LimitsPart({ refreshKey }: { refreshKey: number }) {
    const [limits, setLimits] = useState<EntryLimits | null>(null);
    const [draft, setDraft] = useState<Draft | null>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        let isWanted = true;
        setFailed(false);
        apiFetch<EntryLimits>(PATH).then((answer) => {
            if (!isWanted) return;
            setLimits(answer);
            // What somebody is typing stays.
            setDraft((current) => current ?? draftOf(answer));
        }).catch(() => { if (isWanted) setFailed(true); });
        return () => { isWanted = false; };
    }, [refreshKey, attempt]);

    if (failed && !limits) return <ErrorState variant="inline" description="The limits couldn't be loaded." onRetry={() => setAttempt((count) => count + 1)} />;
    if (!limits || !draft) return <div role="status"><span className="sr-only">Loading</span><Skeleton className="h-52 max-w-[1080px]" /></div>;

    const problems = { messages: problemOf(draft.messages), calls: problemOf(draft.calls) };
    const isChanged = draft.messages.trim() !== String(limits.messagesPerDay) || draft.calls.trim() !== String(limits.callsPerDay) || [...draft.countries].sort().join() !== [...limits.codeCountries].sort().join();
    const save = async () => {
        if (problems.messages || problems.calls) { toast.error("Correct the numbers first"); return; }
        setSaving(true);
        try {
            const saved = await apiFetch<EntryLimits>(PATH, { method: "PUT", body: JSON.stringify({ messagesPerDay: Number(draft.messages), callsPerDay: Number(draft.calls), codeCountries: draft.countries }) });
            setLimits(saved);
            setDraft(draftOf(saved));
            toast.success("Limits saved");
        } catch (error) {
            toast.error((error as Error)?.message || "The limits couldn't be saved");
        } finally {
            setSaving(false);
        }
    };
    const ownName = PHONE_COUNTRIES.find((country) => country.code === limits.ownCountry)?.name ?? "your own country";

    return (
        <div className="max-w-[1080px]">
            <Card className="gap-0 px-4 py-1">
                <Section layout="split" id="per-day" title="Without a code, a day" description="How much entries in public forms and portal enquiries may set off, all together. 0: everything waits for you. Entries proven with a code, and what your team does, never count.">
                    <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
                        <ADay id="held-messages" label="Messages" value={draft.messages} used={limits.used.MESSAGE} error={problems.messages} onChange={(messages) => setDraft({ ...draft, messages })} />
                        <ADay id="held-calls" label="Calls" value={draft.calls} used={limits.used.CALL} error={problems.calls} onChange={(calls) => setDraft({ ...draft, calls })} />
                    </div>
                </Section>
                <Section layout="split" id="countries" title="Codes by SMS and WhatsApp" description="Some foreign numbers cost a lot, so codes go to your own country only, unless you add others here. Codes by email go everywhere.">
                    <div className="space-y-1">
                        <ChoiceList label="Other countries" placeholder={`Only ${ownName}`} className="sm:w-80" value={draft.countries} onChange={(countries) => setDraft({ ...draft, countries })}
                            options={PHONE_COUNTRIES.filter((country) => country.code !== limits.ownCountry).map((country) => ({ id: country.code, label: country.name }))} />
                        <p className="text-xs text-muted-foreground">{draft.countries.length ? `Besides ${ownName}.` : `Codes go to numbers in ${ownName}.`}</p>
                    </div>
                </Section>
            </Card>
            <SaveBar dirty={isChanged} saving={saving} onSave={() => void save()} onDiscard={() => setDraft(draftOf(limits))} />
        </div>
    );
}

function ADay({ id, label, value, used, error, onChange }: { id: string; label: string; value: string; used: number; error: string; onChange: (value: string) => void }) {
    return (
        <div className="min-w-0 space-y-1">
            <Label htmlFor={id}>{label}</Label>
            <div className="flex items-center gap-2">
                <Input id={id} type="number" inputMode="numeric" min={0} max={MOST_A_DAY} step={1} className="w-28" value={value} onChange={(event) => onChange(event.target.value)} aria-invalid={!!error || undefined} aria-describedby={`${id}-note`} />
                <span className="text-sm text-muted-foreground">a day</span>
            </div>
            <p id={`${id}-note`} className={error ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{error || `${used.toLocaleString("en-IN")} today so far`}</p>
        </div>
    );
}
