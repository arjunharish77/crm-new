"use client";

import { useMemo } from "react";
import { SelectItem } from "@/components/ui/select";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { minutesText, zoneName } from "@/lib/booking/times";
import { LoadFailed, useAnswer } from "../portals/payments/shared";
import type { TimesAnswer } from "./api";
import { TimePicker } from "./time-picker";

const ANYBODY = "anybody";
export type Chosen = { startsAt: string | null; userId: string | null };
/** For staff: who, and one of their free times. Hours are those of the workspace. */
export function TimeChoice({ path, value, onChange, error }: { path: string; value: Chosen; onChange: (value: Chosen) => void; error?: string }) {
    const answer = useAnswer<TimesAnswer>(path), data = answer.loading ? null : answer.data;
    const times = useMemo(() => (data?.slots ?? []).filter((slot) => !value.userId || slot.userIds.includes(value.userId)).map((slot) => new Date(slot.startsAt).toISOString()), [data, value.userId]);
    if (answer.error && !answer.loading) return <LoadFailed answer={answer} />;
    if (!data) return <p role="status" className="min-h-40 py-8 text-center text-sm text-muted-foreground">Looking for free times…</p>;
    return (
        <div className="space-y-3">
            {data.people.length > 1 ? (
                <SelectField id="booking-who" label="With" value={value.userId ?? ANYBODY} triggerClassName="sm:w-64" onValueChange={(who) => { const userId = who === ANYBODY ? null : who, slot = data.slots.find((entry) => value.startsAt !== null && entry.startsAt === Date.parse(value.startsAt)); onChange({ userId, startsAt: slot && (!userId || slot.userIds.includes(userId)) ? value.startsAt : null }); }}>
                    <SelectItem value={ANYBODY}>Whoever is free</SelectItem>{data.people.map((person) => <SelectItem key={person.id} value={person.id}>{person.name}</SelectItem>)}
                </SelectField>
            ) : null}
            <TimePicker times={times} zone={data.zone} value={value.startsAt} onChange={(startsAt) => onChange({ ...value, startsAt })} empty="No free times. Look at the working hours, the days off and the page's own limits." />
            {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
            <p className="text-xs text-muted-foreground">{minutesText(data.minutes)}, in {zoneName(data.zone)}.</p>
        </div>
    );
}
