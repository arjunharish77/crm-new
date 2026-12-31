"use client";

import { useState } from "react";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import type { SourceSettings } from "@/lib/capture/sources";
import type { TryOut } from "@/lib/server/capture/intake";
import { CapturedFields } from "./captured-fields";
import { API, send, words } from "./shared";

const RESULT: Record<TryOut["result"], { tone: "success" | "info" | "neutral" | "danger"; label: string }> = {
    CREATED: { tone: "success", label: "A new lead" }, UPDATED: { tone: "info", label: "The lead is there already and is updated" }, UNCHANGED: { tone: "neutral", label: "The lead is there already, nothing changes" }, REFUSED: { tone: "danger", label: "Refused" },
};
const DEAL: Record<string, string> = { CREATED: "A new opportunity", UPDATED: "Its opportunity is updated", REOPENED: "Its opportunity is opened again", UNCHANGED: "Its opportunity stays as it is" };

/** Fills in what the sender would send and shows what would come of it, with the settings as they stand. Nothing is saved. */
export function TryWindow({ id, names, settings, onClose }: { id: string; names: string[]; settings: SourceSettings; onClose: () => void }) {
    const boxes = (names.length ? names : ["Name", "Phone", "Email"]).slice(0, 30);
    const [values, setValues] = useState<Record<string, string>>({}), [result, setResult] = useState<TryOut | null>(null), [trying, setTrying] = useState(false), [failure, setFailure] = useState<string | null>(null);
    const run = async () => {
        setTrying(true); setFailure(null);
        try { setResult(await apiFetch<TryOut>(`${API}/${id}/try`, send("POST", { values: Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim())), settings }))); } catch (error) { setFailure(words(error, "It couldn't be tried out.")); } finally { setTrying(false); }
    };
    return (
        <StandardDialog open onClose={onClose} maxWidth="md" title="Try it out" subtitle="Nothing is saved and nobody is told." actions={<><Button variant="outline" onClick={onClose}>Close</Button><Button onClick={() => void run()} isLoading={trying} disabled={!Object.values(values).some((value) => value.trim())}>Try it out</Button></>}>
            <div className="grid gap-5 md:grid-cols-2">
                <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void run(); }}>
                    <h3 className="text-sm font-semibold">What is sent</h3>
                    {boxes.map((name, index) => (
                        <div key={name} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-2">
                            <Label htmlFor={`try-${index}`} className="truncate font-normal" title={name}>{name}</Label>
                            <Input id={`try-${index}`} value={values[name] ?? ""} onChange={(event) => setValues({ ...values, [name]: event.target.value })} />
                        </div>
                    ))}
                    <button type="submit" hidden aria-hidden tabIndex={-1} />
                </form>
                <div className="min-w-0 space-y-3" aria-live="polite">
                    <h3 className="text-sm font-semibold">What becomes of it</h3>
                    {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : !result ? <p className="text-sm text-muted-foreground">Fill in a few fields and press “Try it out”.</p> : (
                        <>
                            <div className="flex flex-wrap gap-2"><StatusBadge tone={RESULT[result.result].tone}>{RESULT[result.result].label}</StatusBadge>{result.opportunity ? <StatusBadge tone={result.opportunity.result === "CREATED" ? "success" : result.opportunity.result === "UNCHANGED" ? "neutral" : "info"}>{DEAL[result.opportunity.result] ?? "An opportunity"}</StatusBadge> : null}</div>
                            {result.reason ? <p className="text-sm">{result.reason}</p> : null}
                            {result.warning ? <p className="text-sm">{result.warning}</p> : null}
                            {result.result !== "REFUSED" ? <p className="text-sm text-muted-foreground">{result.owner ? `Goes to ${result.owner}.` : "Nobody gets it: no assignment rule fits."}{result.note ? ` Note: ${result.note}` : ""}</p> : null}
                            <CapturedFields title="Lead" fields={result.lead} />
                            <CapturedFields title="Opportunity" fields={result.opportunity?.fields ?? []} />
                            {result.unmatched.length ? <p className="text-xs text-muted-foreground">Not used: {result.unmatched.join(", ")}.</p> : null}
                        </>
                    )}
                </div>
            </div>
        </StandardDialog>
    );
}
