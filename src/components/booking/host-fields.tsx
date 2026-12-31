"use client";

import { X } from "lucide-react";
import { FormField } from "@/components/common/form-field";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DayOff } from "@/lib/booking/settings";
import type { HostSettings } from "./api";

export type HostDraft = { meetingUrl: string; daysOff: DayOff[] };
export const hostDraft = (host: HostSettings): HostDraft => ({ meetingUrl: host.meetingUrl ?? "", daysOff: host.daysOff });
const first = (errors: Record<string, string>, key: string) => errors[key];

/** A person's own link and days off. They hold for their own page and for the pages of their teams. */
export function HostFields({ draft, onChange, errors, disabled, layout = "split" }: { draft: HostDraft; onChange: (draft: HostDraft) => void; errors: Record<string, string>; disabled?: boolean; layout?: "split" | "stacked" }) {
    const change = (index: number, part: Partial<DayOff>) => onChange({ ...draft, daysOff: draft.daysOff.map((day, at) => (at === index ? { ...day, ...part, ...(part.from && (!day.until || day.until < part.from) ? { until: part.from } : {}) } : day)) });
    return (
        <fieldset disabled={disabled} className="min-w-0">
            <Section layout={layout} title="Meeting link" description="For online meetings, for example your own room.">
                <FormField id="host-link" label="Link" error={first(errors, "meetingUrl")} help="Meetings that are booked already move to a new link."><Input type="url" inputMode="url" className="max-w-md" placeholder="https://" maxLength={1000} value={draft.meetingUrl} onChange={(event) => onChange({ ...draft, meetingUrl: event.target.value })} /></FormField>
            </Section>
            <Section layout={layout} title="Days off" description="No times are offered on these days. Bookings that are there already stay.">
                {draft.daysOff.length ? <ul className="space-y-2">{draft.daysOff.map((day, index) => (
                    <li key={index} className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                            <Input type="date" className="w-36" aria-label={`From, line ${index + 1}`} aria-invalid={errors[`daysOff.${index}.from`] ? true : undefined} value={day.from} onChange={(event) => change(index, { from: event.target.value })} />
                            <span className="text-sm text-muted-foreground">to</span>
                            <Input type="date" className="w-36" aria-label={`Until, line ${index + 1}`} aria-invalid={errors[`daysOff.${index}.until`] ? true : undefined} min={day.from || undefined} value={day.until} onChange={(event) => change(index, { until: event.target.value })} />
                            <Input className="w-40" aria-label={`Note, line ${index + 1}`} placeholder="Note" maxLength={120} value={day.note} onChange={(event) => change(index, { note: event.target.value })} />
                            <Button type="button" variant="ghost" size="icon" aria-label={`Remove line ${index + 1}`} onClick={() => onChange({ ...draft, daysOff: draft.daysOff.filter((_, at) => at !== index) })}><X className="size-4" aria-hidden /></Button>
                        </div>
                        {errors[`daysOff.${index}.from`] ?? errors[`daysOff.${index}.until`] ? <p role="alert" className="text-xs text-destructive">{errors[`daysOff.${index}.from`] ?? errors[`daysOff.${index}.until`]}</p> : null}
                    </li>
                ))}</ul> : null}
                {errors.daysOff ? <p role="alert" className="text-xs text-destructive">{errors.daysOff}</p> : null}
                <Button type="button" size="sm" variant="outline" disabled={disabled || draft.daysOff.length >= 100} onClick={() => onChange({ ...draft, daysOff: [...draft.daysOff, { from: "", until: "", note: "" }] })}>Add days off</Button>
            </Section>
        </fieldset>
    );
}
