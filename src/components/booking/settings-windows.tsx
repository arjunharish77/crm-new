"use client";

import { useState } from "react";
import { toast } from "sonner";
import { SelectItem } from "@/components/ui/select";
import { Segmented } from "@/components/ui/segmented";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { apiFetch } from "@/lib/api";
import { FormWindow, LoadFailed, refuse, useAnswer } from "../portals/payments/shared";
import { PAGES_API, send, type HostSettings, type PagesAnswer } from "./api";
import { HostFields, hostDraft, type HostDraft } from "./host-fields";

/** A new page, for a team or for one person. It starts off, with the usual settings. */
export function AddPageWindow({ data, onClose, onAdded }: { data: PagesAnswer; onClose: () => void; onAdded: (id: string) => void }) {
    const [kind, setKind] = useState<"TEAM" | "PERSON">(data.teams.length ? "TEAM" : "PERSON"), [who, setWho] = useState(""), taken = new Set(data.pages.flatMap((page) => page.userId ?? [])), list = kind === "TEAM" ? data.teams : data.people.filter((person) => !taken.has(person.id)), key = kind === "TEAM" ? "teamId" : "userId";
    const save = async () => {
        if (!who) refuse(kind === "TEAM" ? "Choose a team." : "Choose a person.", { [key]: "Choose one" });
        const { id } = await apiFetch<{ id: string }>(PAGES_API, send("POST", { kind, [key]: who }));
        toast.success("Page added. It is still off");
        onAdded(id);
    };
    return (
        <FormWindow title="Add booking page" saveLabel="Add" dirty={!!who} onClose={onClose} save={save}>
            {(errors) => <>
                <Segmented label="Whose page" value={kind} onChange={(next) => { setKind(next); setWho(""); }} options={[{ value: "TEAM", label: "A team" }, { value: "PERSON", label: "One person" }]} />
                <SelectField id="page-owner" label={kind === "TEAM" ? "Team" : "Person"} required value={who || undefined} onValueChange={setWho} error={errors[key]} placeholder="Choose" help={kind === "TEAM" ? "Whoever is free takes the booking." : undefined}>{list.map((entry) => <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>)}</SelectField>
                {list.length ? null : <p className="text-sm text-muted-foreground">{kind === "TEAM" ? "There is no team yet." : "Everybody has a page already."}</p>}
            </>}
        </FormWindow>
    );
}

/** Somebody's meeting link and days off, set by an admin. */
export function HostWindow({ people, onClose, onSaved }: { people: PagesAnswer["people"]; onClose: () => void; onSaved: () => unknown }) {
    const [who, setWho] = useState(""), [draft, setDraft] = useState<HostDraft | null>(null);
    const save = async () => {
        if (!who || !draft) refuse("Choose a person.", { userId: "Choose one" });
        await apiFetch(`${PAGES_API}/people/${encodeURIComponent(who)}`, send("PUT", draft));
        toast.success("Saved");
        await onSaved();
    };
    return (
        <FormWindow title="Meeting link and days off" subtitle="Everybody can set their own under My account, Booking page." saveLabel="Save changes" maxWidth="md" dirty={!!draft} onClose={onClose} save={save}>
            {(errors) => <>
                <SelectField id="host-who" label="Person" required className="w-64 max-w-full" value={who || undefined} placeholder="Choose" error={errors.userId} onValueChange={(next) => { setWho(next); setDraft(null); }}>{people.map((person) => <SelectItem key={person.id} value={person.id}>{person.name}</SelectItem>)}</SelectField>
                {who ? <OneHost key={who} userId={who} draft={draft} onChange={setDraft} errors={errors} /> : null}
            </>}
        </FormWindow>
    );
}
function OneHost({ userId, draft, onChange, errors }: { userId: string; draft: HostDraft | null; onChange: (draft: HostDraft) => void; errors: Record<string, string> }) {
    const answer = useAnswer<HostSettings>(`${PAGES_API}/people/${encodeURIComponent(userId)}`);
    if (answer.error) return <LoadFailed answer={answer} />;
    return answer.data ? <HostFields layout="stacked" draft={draft ?? hostDraft(answer.data)} onChange={onChange} errors={errors} /> : <p role="status" className="py-6 text-center text-sm text-muted-foreground">Loading…</p>;
}
