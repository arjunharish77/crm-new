"use client";

import { useState } from "react";
import { FormField } from "@/components/common/form-field";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { BOOKING_KINDS, bookingSettingsSchema, EVERY_MINUTES, KIND_WORDS, PROOF_WAYS, PROOF_WORDS, type BookingKind, type BookingSettings } from "@/lib/booking/settings";
import { copyText } from "../capture/copy-value";
import { refuse, SwitchRow } from "../portals/payments/shared";
import type { PageShown, Ready } from "./api";

export type PageDraft = { name: string; slug: string; isActive: boolean; settings: BookingSettings };
export const pageDraft = (page: PageShown): PageDraft => ({ name: page.name, slug: page.slug, isActive: page.isActive, settings: page.settings });
/** Boxes without a number would travel as "nothing": they are told about here. */
export function checkDraft(draft: PageDraft): PageDraft {
    const result = bookingSettingsSchema.safeParse(draft.settings);
    if (!result.success) refuse("Check the marked boxes.", Object.fromEntries(result.error.issues.map((issue) => [["settings", ...issue.path].join("."), issue.message])));
    return { ...draft, settings: result.data };
}

/** A number and its unit. Empty is NaN, or null where nothing is an answer. `per` shows a value kept in minutes in hours. */
export function NumberBox({ id, label, unit, value, onChange, error, help, per = 1, isOptional, disabled }: { id: string; label: string; unit: string; value: number | null; onChange: (value: number | null) => void; error?: string; help?: string; per?: number; isOptional?: boolean; disabled?: boolean }) {
    const [text, setText] = useState(""), read = (typed: string) => (typed.trim() ? Math.round(Number(typed.replace(",", ".")) * per) : isOptional ? null : Number.NaN);
    // What is typed stays as it is typed ("1." on the way to "1.5") as long as it says the same as the value.
    const shown = Object.is(read(text), value) ? text : value === null || Number.isNaN(value) ? "" : String(Math.round((value / per) * 100) / 100);
    const described = [error ? `${id}-error` : "", help ? `${id}-help` : ""].filter(Boolean).join(" ") || undefined;
    return (
        <div className="space-y-1">
            <Label htmlFor={id}>{label}</Label>
            <div className="flex items-center gap-2"><Input id={id} className="w-24" inputMode={per === 1 ? "numeric" : "decimal"} maxLength={6} value={shown} disabled={disabled} aria-invalid={error ? true : undefined} aria-describedby={described} onChange={(event) => { setText(event.target.value); onChange(read(event.target.value)); }} /><span className="text-sm text-muted-foreground">{unit}</span></div>
            {error ? <p id={`${id}-error`} className="text-xs text-destructive">{error}</p> : null}
            {help ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{help}</p> : null}
        </div>
    );
}

const NONE = "none";
/** Everything a booking page can be set to. One draft; whoever shows it saves it. */
export function PageSettings({ page, draft, onChange, errors, ready, opportunityTypes, disabled }: { page: PageShown; draft: PageDraft; onChange: (draft: PageDraft) => void; errors: Record<string, string>; ready: Ready; opportunityTypes: Array<{ id: string; name: string }>; disabled?: boolean }) {
    const { settings } = draft, set = (change: Partial<BookingSettings>) => onChange({ ...draft, settings: { ...settings, ...change } }), wrong = (key: string) => errors[`settings.${key}`];
    const setKind = (kind: BookingKind, change: Partial<BookingSettings["kinds"][BookingKind]>) => set({ kinds: { ...settings.kinds, [kind]: { ...settings.kinds[kind], ...change } } }), setChanges = (change: Partial<BookingSettings["changes"]>) => set({ changes: { ...settings.changes, ...change } });
    const number = (value: number | null) => value as number, origin = page.address.slice(0, -page.slug.length), shut = (way: (typeof PROOF_WAYS)[number]) => !ready[way];
    return (
        <fieldset disabled={disabled} className="min-w-0">
            <Section layout="split" title="The page" description="Students see the title and the text.">
                <SwitchRow id="page-on" label="The page is open" checked={draft.isActive} onChange={(isActive) => onChange({ ...draft, isActive })} />
                <div className="flex flex-wrap items-end gap-2">
                    <FormField id="page-slug" label="Address" required error={errors.slug} help="After a change, links you shared before no longer work." className="min-w-0 grow">
                        <Input className="max-w-md font-mono text-xs" maxLength={60} value={draft.slug} onChange={(event) => onChange({ ...draft, slug: event.target.value })} />
                    </FormField>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="min-w-0 break-all text-muted-foreground">{origin}{page.slug}</span>
                    <Button type="button" size="sm" variant="outline" onClick={() => void copyText(page.address, "Link")}>Copy link</Button>
                    {page.isActive ? <Button asChild size="sm" variant="outline"><a href={page.address} target="_blank" rel="noopener noreferrer">Preview</a></Button> : <span className="text-xs text-muted-foreground">Open the page and save to see it.</span>}
                </div>
                <FormField id="page-name" label="Name" required error={errors.name} help="For your team, and the title when that is empty."><Input className="max-w-md" maxLength={120} value={draft.name} onChange={(event) => onChange({ ...draft, name: event.target.value })} /></FormField>
                <FormField id="page-title" label="Title" error={wrong("title")}><Input className="max-w-md" maxLength={120} placeholder={draft.name} value={settings.title} onChange={(event) => set({ title: event.target.value })} /></FormField>
                <FormField id="page-text" label="Text" error={wrong("text")}><Textarea className="max-w-md" rows={3} maxLength={600} value={settings.text} onChange={(event) => set({ text: event.target.value })} /></FormField>
            </Section>
            <Section layout="split" title="What they can book" description="Online meetings need a meeting link of the person who holds them.">
                {BOOKING_KINDS.map((kind) => (
                    <div key={kind} className="flex flex-wrap items-start gap-x-6 gap-y-2">
                        <div className="w-44 pt-6 max-sm:pt-0"><SwitchRow id={`page-kind-${kind}`} label={KIND_WORDS[kind].name} checked={settings.kinds[kind].on} onChange={(on) => setKind(kind, { on })} /></div>
                        {settings.kinds[kind].on ? <NumberBox id={`page-minutes-${kind}`} label="Length" unit="minutes" value={settings.kinds[kind].minutes} error={wrong(`kinds.${kind}.minutes`)} onChange={(minutes) => setKind(kind, { minutes: number(minutes) })} /> : null}
                    </div>
                ))}
                {wrong("kinds") ? <p role="alert" className="text-xs text-destructive">{wrong("kinds")}</p> : null}
            </Section>
            <Section layout="split" title="Times" description="Free times come from the working hours in Agent capacity, less days off, bookings and interviews.">
                <div className="flex flex-wrap gap-x-6 gap-y-3">
                    <SelectField id="page-every" label="A time every" value={String(settings.everyMinutes)} error={wrong("everyMinutes")} triggerClassName="w-32" onValueChange={(value) => set({ everyMinutes: Number(value) })}>{EVERY_MINUTES.map((minutes) => <SelectItem key={minutes} value={String(minutes)}>{minutes} minutes</SelectItem>)}</SelectField>
                    <NumberBox id="page-gap" label="Break between two" unit="minutes" value={settings.gapMinutes} error={wrong("gapMinutes")} onChange={(value) => set({ gapMinutes: number(value) })} />
                    <NumberBox id="page-notice" label="Not sooner than" unit="hours ahead" per={60} value={settings.noticeMinutes} error={wrong("noticeMinutes")} onChange={(value) => set({ noticeMinutes: number(value) })} />
                    <NumberBox id="page-ahead" label="Not later than" unit="days ahead" value={settings.daysAhead} error={wrong("daysAhead")} onChange={(value) => set({ daysAhead: number(value) })} />
                    <NumberBox id="page-most" label="Most for a person" unit="a day" isOptional value={settings.mostADay} error={wrong("mostADay")} help="Empty: no limit." onChange={(value) => set({ mostADay: value })} />
                </div>
            </Section>
            <Section layout="split" title="Proof" description="A student without a link from you gets a code first. It keeps others from booking in their name.">
                <div role="group" aria-label="How the code is sent" className="flex flex-wrap gap-x-6 gap-y-2">
                    {PROOF_WAYS.map((way) => <div key={way} className="flex min-h-8 items-center gap-2"><Checkbox id={`page-prove-${way}`} checked={settings.prove.includes(way)} disabled={disabled || (shut(way) && !settings.prove.includes(way))} onCheckedChange={(on) => set({ prove: on === true ? PROOF_WAYS.filter((entry) => entry === way || settings.prove.includes(entry)) : settings.prove.filter((entry) => entry !== way) })} /><Label htmlFor={`page-prove-${way}`} className="font-normal">{PROOF_WORDS[way]}{shut(way) ? " (not set up)" : ""}</Label></div>)}
                </div>
                {wrong("prove") ? <p role="alert" className="text-xs text-destructive">{wrong("prove")}</p> : null}
                <SelectField id="page-type" label="Also make an opportunity" className="w-64 max-w-full" value={settings.opportunityTypeId ?? NONE} error={wrong("opportunityTypeId")} help="Only for a student you don't know yet." onValueChange={(value) => set({ opportunityTypeId: value === NONE ? null : value })}>
                    <SelectItem value={NONE}>None</SelectItem>{opportunityTypes.map((type) => <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>)}{settings.opportunityTypeId && !opportunityTypes.some((type) => type.id === settings.opportunityTypeId) ? <SelectItem value={settings.opportunityTypeId}>One that isn&apos;t used any more</SelectItem> : null}
                </SelectField>
            </Section>
            <Section layout="split" title="After booking" description="The student gets an email with a link to change the booking.">
                <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
                    <div className="w-44 pt-6 max-sm:pt-0"><SwitchRow id="page-remind" label="Send a reminder" checked={settings.reminderMinutes !== null} onChange={(on) => set({ reminderMinutes: on ? 60 : null })} /></div>
                    {settings.reminderMinutes === null ? null : <NumberBox id="page-reminder" label="How long before" unit="minutes" value={settings.reminderMinutes} error={wrong("reminderMinutes")} onChange={(value) => set({ reminderMinutes: value })} />}
                </div>
                <div className="flex flex-wrap gap-x-6"><SwitchRow id="page-move" label="They may move it" checked={settings.changes.move} onChange={(move) => setChanges({ move })} /><SwitchRow id="page-cancel" label="They may cancel it" checked={settings.changes.cancel} onChange={(cancel) => setChanges({ cancel })} /></div>
                {settings.changes.move || settings.changes.cancel ? <div className="flex flex-wrap gap-x-6 gap-y-3">
                    <NumberBox id="page-until" label="Until" unit="hours before" per={60} value={settings.changes.untilMinutes} error={wrong("changes.untilMinutes")} onChange={(value) => setChanges({ untilMinutes: number(value) })} />
                    {settings.changes.move ? <NumberBox id="page-times" label="Move it at most" unit="times" value={settings.changes.most} error={wrong("changes.most")} onChange={(value) => setChanges({ most: number(value) })} /> : null}
                </div> : null}
            </Section>
        </fieldset>
    );
}
