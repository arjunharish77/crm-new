"use client";

import { useMemo, useState } from "react";
import { Plus, X } from "lucide-react";
import { ChoiceControl } from "@/components/portals/builder/controls";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MESSAGE_VALUES, type FirstCallMessage, type MessageValue, type NextTry } from "@/lib/first-call/rules";
import type { Choice, FirstCallOptions, Template } from "@/lib/first-call/settings-view";

// The larger parts of the window of a first call rule: who is asked, the tries, and the messages.

export const Wrong = ({ children }: { children?: string }) => (children ? <p role="alert" className="text-xs text-destructive">{children}</p> : null);

export function PeopleList({ people, chosen, error, onChange }: { people: Choice[]; chosen: string[]; error?: string; onChange: (ids: string[]) => void }) {
    const [find, setFind] = useState(""), word = find.trim().toLowerCase(), list = people.filter((person) => !word || person.name.toLowerCase().includes(word)), gone = chosen.filter((id) => !people.some((person) => person.id === id));
    return (
        <fieldset className="space-y-1">
            <legend className="mb-1 text-sm font-medium">People <span className="font-normal text-muted-foreground">({chosen.length} chosen)</span></legend>
            {people.length > 8 ? <Input type="search" aria-label="Find a person" placeholder="Find a person" value={find} onChange={(event) => setFind(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} /> : null}
            <div className="grid max-h-36 gap-x-4 overflow-y-auto rounded-md border px-2.5 py-1 sm:grid-cols-2">
                {list.map((person) => <div key={person.id} className="flex min-h-7 min-w-0 items-center gap-2"><Checkbox id={`rule-person-${person.id}`} checked={chosen.includes(person.id)} onCheckedChange={(on) => onChange(on === true ? [...chosen, person.id] : chosen.filter((id) => id !== person.id))} /><Label htmlFor={`rule-person-${person.id}`} className="min-w-0 truncate font-normal">{person.name}</Label></div>)}
                {list.length ? null : <p className="py-1 text-sm text-muted-foreground">Nobody by that name.</p>}
            </div>
            {gone.length ? <p className="text-xs text-muted-foreground">{gone.length === 1 ? "One chosen person doesn't work here any more." : `${gone.length} chosen people don't work here any more.`} <button type="button" className="text-primary hover:underline" onClick={() => onChange(chosen.filter((id) => !gone.includes(id)))}>Take them out</button></p> : null}
            <Wrong>{error}</Wrong>
        </fieldset>
    );
}

type Unit = "minutes" | "hours" | "days" | "SAME" | "NEXT";
const UNITS: Array<{ value: Unit; label: string }> = [{ value: "minutes", label: "minutes later" }, { value: "hours", label: "hours later" }, { value: "days", label: "days later" }, { value: "SAME", label: "The same day at" }, { value: "NEXT", label: "The next day at" }];
const PER = { minutes: 1, hours: 60, days: 1440 } as const;
const unitOf = (next: NextTry): Unit => ("day" in next ? next.day : next.minutes && next.minutes % 1440 === 0 ? "days" : next.minutes && next.minutes % 60 === 0 ? "hours" : "minutes");

function OneTry({ at, value, error, onChange, onRemove }: { at: number; value: NextTry; error?: string; onChange: (next: NextTry) => void; onRemove: () => void }) {
    // The unit is kept here: "60 minutes" doesn't turn into "1 hour" while it is typed.
    const [unit, setUnit] = useState<Unit>(() => unitOf(value)), shown = "day" in value ? "" : Number.isNaN(value.minutes) ? "" : String(value.minutes / PER[unit as keyof typeof PER]);
    const change = (next: Unit) => { setUnit(next); onChange(next === "SAME" || next === "NEXT" ? { day: next, at: "day" in value ? value.at : "10:00" } : { minutes: ("day" in value ? 1 : Number(shown) || 1) * PER[next] }); };
    return (
        <li className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
                <span className="w-14 shrink-0 text-sm text-muted-foreground">Try {at + 1}</span>
                {"day" in value ? null : <Input aria-label={`Try ${at + 1}: how much later`} className="w-20" inputMode="numeric" maxLength={5} value={shown} aria-invalid={error ? true : undefined} onChange={(event) => onChange({ minutes: event.target.value.trim() ? Math.round(Number(event.target.value) * PER[unit as keyof typeof PER]) : Number.NaN })} />}
                <Select value={unit} onValueChange={(next) => change(next as Unit)}><SelectTrigger aria-label={`Try ${at + 1}: when`} className="w-40"><SelectValue /></SelectTrigger><SelectContent>{UNITS.map((one) => <SelectItem key={one.value} value={one.value}>{one.label}</SelectItem>)}</SelectContent></Select>
                {"day" in value ? <Input type="time" aria-label={`Try ${at + 1}: time`} className="w-28" value={value.at} aria-invalid={error ? true : undefined} onChange={(event) => onChange({ day: value.day, at: event.target.value })} /> : null}
                <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove try ${at + 1}`} onClick={onRemove}><X /></Button>
            </div>
            <Wrong>{error}</Wrong>
        </li>
    );
}
/** Each try counts from the one before it. */
export function Tries({ tries, errors, onChange }: { tries: NextTry[]; errors: Record<string, string>; onChange: (tries: NextTry[]) => void }) {
    // Rows have no id of their own; one is kept here so that removing a row doesn't mix up what is typed.
    const [keys, setKeys] = useState(() => tries.map((_, at) => at)), wrong = (at: number) => Object.entries(errors).find(([path]) => path === `settings.tries.${at}` || path.startsWith(`settings.tries.${at}.`)) ? "Type a number from 1 minute to 14 days, or a time." : undefined;
    return (
        <div className="space-y-2">
            {tries.length ? <ol className="space-y-1.5">{tries.map((value, at) => <OneTry key={keys[at] ?? at} at={at} value={value} error={wrong(at)} onChange={(next) => onChange(tries.map((one, index) => (index === at ? next : one)))} onRemove={() => { setKeys(keys.filter((_, index) => index !== at)); onChange(tries.filter((_, index) => index !== at)); }} />)}</ol> : <p className="text-sm text-muted-foreground">No more tries: one call, then it ends.</p>}
            {tries.length < 10 ? <Button type="button" size="sm" variant="outline" onClick={() => { setKeys([...keys, Math.max(-1, ...keys) + 1]); onChange([...tries, { day: "NEXT", at: "10:00" }]); }}><Plus />Add try</Button> : null}
        </div>
    );
}

const plain = (name: string) => name.toLowerCase().replace(/^lead[._]/, "").replace(/[^a-z]/g, "");
const GUESSES: Record<string, MessageValue> = { firstname: "firstName", name: "name", fullname: "name", leadname: "name", studentname: "name", agent: "agent", agentname: "agent", owner: "agent", ownername: "agent", counsellor: "agent", when: "when", time: "when", date: "when", link: "link", url: "link", bookinglink: "link", linkend: "linkEnd" };
const VALUES = Object.entries(MESSAGE_VALUES) as Array<[MessageValue, { label: string }]>;
type Blanks = NonNullable<FirstCallMessage["sms"]>["blanks"];
const guessed = (template: Template): Blanks => Object.fromEntries(template.fields.flatMap(({ key, label }) => { const from = GUESSES[plain(key)] ?? GUESSES[plain(label)]; return from ? [[key, { from }]] : []; }));

/** `without`: values that say nothing in this message, such as when we call back after the last try. */
export function MessageFields({ value, options, path, errors, without = [], onChange }: { value: FirstCallMessage; options: FirstCallOptions; path: string; errors: Record<string, string>; without?: MessageValue[]; onChange: (value: FirstCallMessage) => void }) {
    return <div className="grid items-start gap-x-5 gap-y-3 md:grid-cols-2">{(["whatsapp", "sms"] as const).map((channel) => <Channel key={channel} channel={channel} value={value[channel]} options={options} error={errors[`${path}.${channel}`]} without={without} onChange={(next) => onChange({ ...value, [channel]: next })} />)}</div>;
}
function Channel({ channel, value, options, error, without, onChange }: { channel: "whatsapp" | "sms"; value: { templateId: string; numberId?: string | null; blanks: Blanks } | null; options: FirstCallOptions; error?: string; without: MessageValue[]; onChange: (value: never) => void }) {
    const name = channel === "sms" ? "SMS" : "WhatsApp", templates = options.templates[channel], template = templates.find((one) => one.id === value?.templateId), choices = useMemo(() => [...VALUES.filter(([key]) => !without.includes(key)).map(([key, { label }]) => ({ value: key as string, label })), { value: "text", label: "Words you type" }], [without]);
    const set = (next: typeof value) => onChange(next as never), pick = (id: string | undefined) => { const next = templates.find((one) => one.id === id); set(next ? { templateId: next.id, blanks: guessed(next) } : null); };
    return (
        <div className="min-w-0 space-y-2">
            <ChoiceControl label={name} value={value?.templateId} none={channel === "sms" ? "No SMS" : "No WhatsApp message"} choices={templates.map((one) => ({ value: one.id, label: one.name }))} onChange={pick}
                help={!options[channel] ? `${name} isn't set up for this workspace yet, so nothing goes out.` : templates.length ? undefined : channel === "sms" ? "Add a template in Settings › Communications first." : "No approved template yet."} />
            {template ? <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 px-2.5 py-2 text-xs">{template.text}</p> : null}
            {template && (template.numbers?.length ?? 0) > 1 ? <ChoiceControl label="Sent from" value={value?.numberId ?? undefined} none="The number they already chat with, else the usual one" choices={(template.numbers ?? []).map((one) => ({ value: one.id, label: one.name }))} onChange={(numberId) => value && set({ ...value, numberId: numberId ?? null })} /> : null}
            {value && template?.fields.map(({ key, label }) => {
                const blank = value.blanks[key], put = (next: Blanks[string] | null) => { const { [key]: _old, ...rest } = value.blanks; set({ ...value, blanks: next ? { ...rest, [key]: next } : rest }); };
                return (
                    <div key={key} className="space-y-1">
                        <ChoiceControl inline label={/^blank/i.test(label) ? label : `Blank: ${label}`} value={blank?.from} placeholder="Choose" choices={choices} onChange={(from) => put(from ? { from: from as MessageValue, ...(from === "text" ? { text: "" } : {}) } : null)} />
                        {blank?.from === "text" ? <Input aria-label={`Words for ${label}`} maxLength={500} value={blank.text ?? ""} onChange={(event) => put({ from: "text", text: event.target.value })} /> : null}
                    </div>
                );
            })}
            <Wrong>{error}</Wrong>
        </div>
    );
}
