"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { byDay, clockText } from "@/lib/booking/times";
import { cn } from "@/lib/utils";

/** Free times, a day at a time. The days are those of `zone`, so a late time can be on the next day for somebody abroad. */
export function TimePicker({ times, zone, value, onChange, empty = "There are no free times at the moment." }: { times: string[]; zone: string; value: string | null; onChange: (time: string | null) => void; empty?: string }) {
    const days = useMemo(() => byDay(times.map((time) => Date.parse(time)), zone), [times, zone]), [chosen, setChosen] = useState<string | null>(null);
    const at = value ? Date.parse(value) : null, day = days.find((entry) => entry.day === chosen) ?? days.find((entry) => at !== null && entry.times.includes(at)) ?? days[0];
    if (!day) return <p role="status" className="rounded-lg border px-3 py-4 text-sm text-muted-foreground">{empty}</p>;
    return (
        <div className="min-w-0 space-y-3">
            <div role="group" aria-label="Day" className="flex gap-1.5 overflow-x-auto pb-1">
                {days.map((entry) => {
                    const [weekday, number, month] = entry.label.split(" "), isOn = entry.day === day.day;
                    return (
                        <button key={entry.day} type="button" aria-pressed={isOn} aria-label={`${entry.label}, ${entry.times.length} free`} onClick={() => { setChosen(entry.day); if (at !== null && !entry.times.includes(at)) onChange(null); }}
                            className={cn("flex min-w-14 shrink-0 flex-col items-center rounded-md border px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", isOn ? "border-primary bg-primary/10 font-semibold" : "bg-card hover:bg-muted")}>
                            <span>{weekday.slice(0, 3)}</span><span className="text-base font-semibold leading-5">{number}</span><span>{month.slice(0, 3)}</span>
                        </button>
                    );
                })}
            </div>
            <div className="space-y-2">
                <p className="text-sm font-medium" aria-live="polite">{day.label}</p>
                <div role="group" aria-label={`Times on ${day.label}`} className="grid max-h-64 grid-cols-3 gap-1.5 overflow-y-auto p-0.5 sm:grid-cols-4">
                    {day.times.map((time) => <Button key={time} type="button" size="sm" variant={time === at ? "default" : "outline"} aria-pressed={time === at} className="w-full tabular-nums" onClick={() => onChange(new Date(time).toISOString())}>{clockText(time, zone)}</Button>)}
                </div>
            </div>
        </div>
    );
}
