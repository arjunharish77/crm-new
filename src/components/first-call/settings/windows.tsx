"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import { NumberBox } from "@/components/booking/page-settings";
import { RecordPicker } from "@/components/common/record-picker";
import { StandardDialog } from "@/components/common/standard-dialog";
import { FormWindow, refuse, SwitchRow } from "@/components/portals/payments/shared";
import { saidBy } from "@/components/portals/portal-api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { STATE_LABELS } from "@/lib/first-call/people";
import { callSettings, FIRST_CALL_STARTS, START_LABELS } from "@/lib/first-call/rules";
import type { FirstCallSetup, TryAnswer } from "@/lib/first-call/settings-view";
import { SETUP_API } from "./rule-window";

/** What counts for every rule. */
export function EverybodyWindow({ setup, onClose, onSaved }: { setup: FirstCallSetup; onClose: () => void; onSaved: () => unknown }) {
    const [draft, setDraft] = useState(setup.settings);
    const save = async () => {
        const result = callSettings.safeParse(draft);
        if (!result.success) refuse("Check the marked boxes.", Object.fromEntries(result.error.issues.map((issue) => [issue.path.join("."), "Type a number from 0 to 240."])));
        await apiFetch(SETUP_API, { method: "PUT", body: JSON.stringify({ ...result.data, version: setup.settingsVersion }) });
        toast.success("Saved");
        await onSaved();
    };
    return (
        <FormWindow title="Settings for all rules" saveLabel="Save changes" dirty={JSON.stringify(draft) !== JSON.stringify(setup.settings)} onClose={onClose} save={save}>
            {(errors) => <>
                <NumberBox id="first-away" label="Somebody counts as away after" unit="minutes without using the CRM" value={draft.awayAfter} error={errors.awayAfter} help="Away people aren't asked, even when they are Online. 0: never away." onChange={(value) => setDraft({ ...draft, awayAfter: value as number })} />
                <SwitchRow id="first-name" label="Show the student's name on a locked phone" help="Off: the alert only says that a student waits for a call." checked={draft.nameOnAlert} onChange={(nameOnAlert) => setDraft({ ...draft, nameOnAlert })} />
            </>}
        </FormWindow>
    );
}

/** Asks the server what the rules would do. Nothing starts. */
export function TryWindow({ onClose }: { onClose: () => void }) {
    const [leadId, setLeadId] = useState<string | null>(null), [start, setStart] = useState<(typeof FIRST_CALL_STARTS)[number]>("NEW"), [answer, setAnswer] = useState<TryAnswer | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false), turn = useRef(0);
    const clear = () => { turn.current += 1; setAnswer(null); setError(null); setBusy(false); };
    const run = async () => {
        if (!leadId) return setError("Choose a lead.");
        const mine = ++turn.current;
        setBusy(true); setError(null);
        try { const result = await apiFetch<TryAnswer>(`${SETUP_API}/try`, { method: "POST", body: JSON.stringify({ leadId, start }) }); if (mine === turn.current) setAnswer(result); }
        catch (problem) { if (mine === turn.current) setError(saidBy(problem)); }
        finally { if (mine === turn.current) setBusy(false); }
    };
    return (
        <StandardDialog open onClose={onClose} title="Try with a lead" subtitle="Shows what would happen. Nobody is called." maxWidth="sm" actions={<><Button variant="outline" onClick={onClose}>Close</Button><Button isLoading={busy} disabled={busy} onClick={() => void run()}>Try</Button></>}>
            <div className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1"><Label htmlFor="try-lead">Lead</Label><RecordPicker id="try-lead" entity="lead" value={leadId} onChange={(id) => { setLeadId(id); clear(); }} /></div>
                    <SelectField id="try-start" label="What happens" value={start} onValueChange={(next) => { setStart(next as typeof start); clear(); }}>{FIRST_CALL_STARTS.map((one) => <SelectItem key={one} value={one}>{START_LABELS[one]}</SelectItem>)}</SelectField>
                </div>
                {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                <div aria-live="polite" className="min-h-40">{answer ? <Result answer={answer} /> : null}</div>
            </div>
        </StandardDialog>
    );
}
function Result({ answer }: { answer: TryAnswer }) {
    const free = answer.people.filter((person) => person.state === "FREE").length, off = answer.off.length ? <p className="text-xs text-muted-foreground">Switched off, but would fit too: {answer.off.join(", ")}.</p> : null;
    if (!answer.rule) return <div className="space-y-2 rounded-lg border px-3 py-2.5"><p className="text-sm font-medium">No rule fits, so no first call starts.</p>{off}</div>;
    return (
        <div className="space-y-2 rounded-lg border px-3 py-2.5 text-sm">
            <p><span className="font-medium">{answer.rule.name}</span> fits{answer.opportunity ? ` (looked at the opportunity ${answer.opportunity} too)` : ""}.</p>
            {answer.stops ? <p className="rounded-md bg-status-warning px-2.5 py-1.5 text-status-warning-foreground">{answer.stops}</p> : <p>{answer.at ? `The first call would be made ${formatWorkspaceDateTime(answer.at)}, when working time begins.` : "The first call would be made at once."}</p>}
            {answer.people.length ? <>
                <p className="text-muted-foreground">{free ? `${free} of ${answer.people.length} are free now, asked in this order:` : "Nobody is free right now. Whoever becomes free first is asked:"}</p>
                <ol className="max-h-52 divide-y overflow-y-auto">{answer.people.map((person) => <li key={person.id} className="flex items-center justify-between gap-3 py-1"><span className="min-w-0 truncate">{person.name}{person.isOwner ? <span className="text-muted-foreground"> (owner)</span> : null}</span><Badge tone={person.state === "FREE" ? "success" : "neutral"}>{STATE_LABELS[person.state]}</Badge></li>)}</ol>
            </> : <p className="rounded-md bg-status-warning px-2.5 py-1.5 text-status-warning-foreground">This rule names nobody who could be asked for them. Choose a team or people in the rule.</p>}
            {off}
        </div>
    );
}
