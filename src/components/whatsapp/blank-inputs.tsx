"use client";

import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

// Inputs for the two kinds of blank that aren't words or a file (W15): a place on top of a template, and
// the end of a limited-time offer. Used by the template's settings and by the chat's template form.

type PlaceDraft = { latitude: string; longitude: string; name: string; address: string };
/** A place being typed, kept as JSON text: the numbers stay as typed until they are sent. */
export function placeDraft(value: string | null | undefined): PlaceDraft {
    let found: Record<string, unknown> = {};
    try { const parsed: unknown = JSON.parse(value || "{}"); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) found = parsed as Record<string, unknown>; } catch { found = {}; }
    const text = (item: unknown) => (typeof item === "string" || typeof item === "number" ? String(item) : "");
    return { latitude: text(found.latitude), longitude: text(found.longitude), name: text(found.name), address: text(found.address) };
}
export const placeIsEmpty = (value: string | null | undefined) => Object.values(placeDraft(value)).every((item) => !item.trim());

export function PlaceInputs({ value, onChange, label }: { value: string; onChange: (json: string) => void; label: string }) {
    const place = placeDraft(value);
    const set = (patch: Partial<PlaceDraft>) => onChange(JSON.stringify({ ...place, ...patch }));
    return (
        <div className="grid gap-2 sm:grid-cols-2">
            <Input aria-label={`${label}: latitude`} placeholder="Latitude, such as 12.9716" inputMode="decimal" maxLength={20} value={place.latitude} onChange={(event) => set({ latitude: event.target.value })} />
            <Input aria-label={`${label}: longitude`} placeholder="Longitude, such as 77.5946" inputMode="decimal" maxLength={20} value={place.longitude} onChange={(event) => set({ longitude: event.target.value })} />
            <Input aria-label={`${label}: name of the place`} placeholder="Name, such as City campus" maxLength={200} value={place.name} onChange={(event) => set({ name: event.target.value })} />
            <Input aria-label={`${label}: address`} placeholder="Address" maxLength={200} value={place.address} onChange={(event) => set({ address: event.target.value })} />
        </div>
    );
}

const NONE = "none";
/**
 * When an offer ends: "after:48h" or "after:3d" (that long after the message is sent), or
 * "at:2027-01-05T18:00" (a date and time in the workspace's time zone). `allowNone`: "No default" is a choice.
 */
export function OfferEndInputs({ value, onChange, label, allowNone }: { value: string; onChange: (value: string) => void; label: string; allowNone?: boolean }) {
    const after = /^after:(\d*)(h|d)$/.exec(value), at = /^at:(.*)$/.exec(value);
    const mode = after ? "after" : at ? "at" : NONE;
    return (
        <div className="grid items-start gap-2 sm:grid-cols-2">
            <Select value={mode} onValueChange={(next) => onChange(next === "after" ? "after:48h" : next === "at" ? "at:" : "")}>
                <SelectTrigger aria-label={`${label}: how it ends`} className="w-full"><SelectValue placeholder="Choose when it ends" /></SelectTrigger>
                <SelectContent>
                    {allowNone ? <SelectItem value={NONE}>No default</SelectItem> : null}
                    <SelectItem value="after">Some time after it is sent</SelectItem>
                    <SelectItem value="at">On a date, at a time</SelectItem>
                </SelectContent>
            </Select>
            {after ? (
                <div className="flex gap-2">
                    <Input aria-label={`${label}: how long after sending`} type="number" min={1} max={2160} inputMode="numeric" className="w-24" value={after[1]} onChange={(event) => onChange(`after:${event.target.value.replace(/\D/g, "").slice(0, 4)}${after[2]}`)} />
                    <Select value={after[2]} onValueChange={(unit) => onChange(`after:${after[1]}${unit}`)}>
                        <SelectTrigger aria-label={`${label}: hours or days`} className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent><SelectItem value="h">hours</SelectItem><SelectItem value="d">days</SelectItem></SelectContent>
                    </Select>
                </div>
            ) : at ? <Input aria-label={`${label}: date and time`} type="datetime-local" value={at[1]} onChange={(event) => onChange(`at:${event.target.value.slice(0, 16)}`)} />
                : null}
        </div>
    );
}
