"use client";

import { useEffect, useState } from "react";
import { FormField } from "@/components/common/form-field";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiFetch } from "@/lib/api";
import { PROOF_WAYS, PROOF_WORDS } from "@/lib/booking/settings";
import { codeCheckProblem, codeQuestions, HOURLY_LIMIT, hourlyLimitProblem, offeredWays, possibleWays, readCodeCheck, type CodeCheck, type ReadyWays } from "@/lib/forms/code-check";
import type { FormLayout } from "@/lib/forms/form-schema";

// What holds a flood of entries back: a code for each visitor, and how many the form takes in an hour. In the settings of
// the form builder. Left alone, both stay out of the form's settings.

export function EntryRulesSettings({ layout, codeCheck, hourlyLimit, onChange }: { layout: FormLayout; codeCheck: unknown; hourlyLimit: unknown; onChange: (change: { codeCheck?: CodeCheck; hourlyLimit?: number | null }) => void }) {
    const [ready, setReady] = useState<ReadyWays | null>(null);
    useEffect(() => {
        let left = false;
        apiFetch<ReadyWays>("/forms/code-ways").then((ways) => { if (!left) setReady(ways); }).catch(() => undefined);
        return () => { left = true; };
    }, []);
    const check = readCodeCheck(codeCheck), questions = codeQuestions(layout), possible = ready ? possibleWays(questions, ready) : [], shown = offeredWays(check, possible);
    const problem = ready ? codeCheckProblem(layout, { codeCheck: check }, ready) : null, limitProblem = hourlyLimitProblem(hourlyLimit);
    const why = (way: (typeof PROOF_WAYS)[number]) => !(way === "EMAIL" ? questions.email : questions.phone) ? (way === "EMAIL" ? " (no email question)" : " (no phone question)") : !ready?.[way] ? " (not set up)" : "";
    return (
        <div className="mt-3 space-y-3">
            <FormField id="settings-hourly-limit" label="Most entries an hour, from everybody" error={limitProblem} help={`Empty: ${HOURLY_LIMIT.start.toLocaleString("en-US")}. At most ${HOURLY_LIMIT.most.toLocaleString("en-US")}.`}>
                <Input type="number" inputMode="numeric" min={1} max={HOURLY_LIMIT.most} className="w-32" placeholder={String(HOURLY_LIMIT.start)} value={typeof hourlyLimit === "number" ? hourlyLimit : ""} onChange={(event) => onChange({ hourlyLimit: event.target.value === "" ? null : Number(event.target.value) })} />
            </FormField>
            <div className="space-y-1">
                <Label htmlFor="settings-code-check">Ask visitors for a code first</Label>
                <Select value={check.mode} onValueChange={(mode) => onChange({ codeCheck: { ...check, mode: mode as CodeCheck["mode"] } })}>
                    <SelectTrigger id="settings-code-check" className="w-full" aria-invalid={problem ? true : undefined} aria-describedby="settings-code-check-help"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="OFF">Off</SelectItem><SelectItem value="ALWAYS">Always</SelectItem></SelectContent>
                </Select>
                {problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : null}
                <p id="settings-code-check-help" className="text-xs text-muted-foreground">It proves the email or phone they typed is theirs. Off: the form only asks while far more entries come in than usual.</p>
            </div>
            {ready && (check.mode === "ALWAYS" || possible.length > 1) ? (
                <div role="group" aria-label="Send the code by" className="space-y-1">
                    <p className="text-sm font-medium">Send the code by</p>
                    {PROOF_WAYS.map((way) => { const isOn = shown.includes(way) || check.ways.includes(way), isShut = !possible.includes(way); return (
                        <div key={way} className="flex min-h-8 items-center gap-2 max-md:min-h-10">
                            <Checkbox id={`settings-code-${way}`} checked={isOn} disabled={isShut && !isOn} onCheckedChange={(on) => { const now = check.ways.length ? check.ways : shown; onChange({ codeCheck: { ...check, ways: PROOF_WAYS.filter((entry) => (entry === way ? on === true : now.includes(entry))) } }); }} />
                            <Label htmlFor={`settings-code-${way}`} className="font-normal">{PROOF_WORDS[way]}{why(way)}</Label>
                        </div>
                    ); })}
                </div>
            ) : null}
        </div>
    );
}
