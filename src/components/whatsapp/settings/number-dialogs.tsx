"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { UnsavedGuard, differs } from "@/app/dashboard/settings/components/unsaved-guard";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { templateTitle } from "@/lib/whatsapp/chat-types";
import type { NumberRow, TeamRow } from "./types";

// Settings › WhatsApp › Accounts and numbers: who may start chats from a number and each team's default
// number (W16), and the templates a number may send, several at a time (W14).

/** "Everyone", or the teams a number is limited to, for the number's line. */
export function numberAccessText(number: NumberRow, teams: TeamRow[]): string {
    if (number.teamIds === null) return "Everyone";
    const names = teams.filter((team) => number.teamIds!.includes(team.id)).map((team) => team.name);
    return names.length ? names.join(", ") : "Workspace admins only";
}

export const NUMBER_TEAMS_HELP = "This limits who can start a new chat from the number and choose it. People can always read and answer the chats of leads they can open, whatever their team, and workspace admins can use every number.";

export function NumberTeamsDialog({ number, teams, onClose, onSaved }: { number: NumberRow; teams: TeamRow[]; onClose: () => void; onSaved: () => void }) {
    const [limit, setLimit] = useState<string[] | null>(number.teamIds);
    const [defaults, setDefaults] = useState<string[]>(number.defaultForTeamIds);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const dirty = differs(limit, number.teamIds) || differs(defaults, number.defaultForTeamIds);
    const allowed = (teamId: string) => limit === null || limit.includes(teamId);
    const setLimited = (teamId: string, on: boolean) => {
        setLimit((current) => (on ? [...new Set([...(current ?? []), teamId])] : (current ?? []).filter((id) => id !== teamId)));
        // A team that may not use the number can't have it as its default.
        if (!on) setDefaults((current) => current.filter((id) => id !== teamId));
    };
    const save = async () => {
        setSaving(true);
        setError(null);
        try {
            await apiFetch(`/communications/whatsapp/numbers/${number.id}`, { method: "PATCH", body: JSON.stringify({ teamIds: limit, defaultForTeamIds: defaults.filter(allowed) }) });
            toast.success("Number saved");
            onSaved();
        } catch (failure) {
            setError((failure as Error)?.message || "The number couldn't be saved");
        } finally {
            setSaving(false);
        }
    };
    return (
        <StandardDialog
            open onClose={saving ? () => undefined : onClose} title={`Teams for ${number.displayPhone}`} subtitle={NUMBER_TEAMS_HELP}
            actions={<><Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button><Button onClick={() => void save()} disabled={saving} isLoading={saving}>Save changes</Button></>}
        >
            <UnsavedGuard dirty={dirty} pending={saving} />
            <div className="space-y-4">
                {error ? <p role="alert" className="rounded-md border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{error}</p> : null}
                <fieldset className="space-y-2">
                    <legend className="text-sm font-medium">Who can start chats from this number</legend>
                    <RadioGroup value={limit === null ? "all" : "some"} aria-label="Who can start chats from this number" onValueChange={(value) => { if (value === "all") setLimit(null); else setLimit(number.teamIds ?? []); }}>
                        <div className="flex items-center gap-2"><RadioGroupItem value="all" id="number-teams-all" /><Label htmlFor="number-teams-all">Everyone with WhatsApp access</Label></div>
                        <div className="flex items-center gap-2"><RadioGroupItem value="some" id="number-teams-some" /><Label htmlFor="number-teams-some">Only the teams ticked below</Label></div>
                    </RadioGroup>
                </fieldset>
                {!teams.length ? <p className="text-sm text-muted-foreground">This workspace has no teams yet. Add teams in Settings › Users &amp; Teams first.</p> : (
                    <div className="overflow-hidden rounded-xl border bg-card">
                        <Table>
                            <TableHeader><TableRow><TableHead>Team</TableHead>{limit === null ? null : <TableHead>Can start chats</TableHead>}<TableHead>Default for new chats</TableHead></TableRow></TableHeader>
                            <TableBody>
                                {teams.map((team) => (
                                    <TableRow key={team.id}>
                                        <TableCell className="max-w-48 truncate" title={team.name}>{team.name}</TableCell>
                                        {limit === null ? null : <TableCell><Checkbox aria-label={`${team.name} can start chats from this number`} checked={limit.includes(team.id)} onCheckedChange={(checked) => setLimited(team.id, checked === true)} /></TableCell>}
                                        <TableCell><Checkbox aria-label={`This is ${team.name}'s default number`} disabled={!allowed(team.id)} checked={defaults.includes(team.id) && allowed(team.id)} onCheckedChange={(checked) => setDefaults((current) => (checked === true ? [...new Set([...current, team.id])] : current.filter((id) => id !== team.id)))} /></TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                )}
                <p className="text-xs text-muted-foreground">{limit !== null && !limit.length ? "No team ticked: only workspace admins can start chats from this number. " : ""}A team has one default number: ticking it here takes it from the number that had it. A team without one, and people without a team, start from the workspace&apos;s default number.</p>
            </div>
        </StandardDialog>
    );
}

type NumberTemplate = { id: string; name: string; language: string; status: string; category: string; onNumber: boolean };

/** The templates one number may send: tick or untick several, then save once. */
export function NumberTemplatesDialog({ number, onClose, onSaved }: { number: NumberRow; onClose: () => void; onSaved: () => void }) {
    const [templates, setTemplates] = useState<NumberTemplate[] | null>(null);
    const [failed, setFailed] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [chosen, setChosen] = useState<Set<string>>(new Set());
    const [term, setTerm] = useState("");
    const [saving, setSaving] = useState(false);
    useEffect(() => {
        let stale = false;
        setFailed(null);
        apiFetch<{ templates: NumberTemplate[] }>(`/communications/whatsapp/numbers/${number.id}/templates`).then((result) => {
            if (stale) return;
            setTemplates(result.templates);
            setChosen(new Set(result.templates.filter((item) => item.onNumber).map((item) => item.id)));
        }, (error: Error) => { if (!stale) setFailed(error?.message || "The templates couldn't be loaded."); });
        return () => { stale = true; };
    }, [number.id, attempt]);
    const opened = (templates ?? []).filter((item) => item.onNumber).map((item) => item.id).sort();
    const dirty = !!templates && differs([...chosen].sort(), opened);
    const needle = term.trim().toLowerCase();
    const shown = (templates ?? []).filter((item) => !needle || `${item.name} ${templateTitle(item.name)}`.toLowerCase().includes(needle));
    const setAll = (on: boolean) => setChosen((current) => { const next = new Set(current); for (const item of shown) { if (on) next.add(item.id); else next.delete(item.id); } return next; });
    const save = async () => {
        setSaving(true);
        try {
            const result = await apiFetch<{ added: number; removed: number }>(`/communications/whatsapp/numbers/${number.id}/templates`, { method: "PUT", body: JSON.stringify({ templateIds: [...chosen] }) });
            toast.success(result.added || result.removed ? `${result.added} added, ${result.removed} removed` : "Nothing changed");
            onSaved();
        } catch (error) {
            toast.error((error as Error)?.message || "The templates couldn't be saved");
        } finally {
            setSaving(false);
        }
    };
    return (
        <StandardDialog
            open onClose={saving ? () => undefined : onClose} title={`Templates for ${number.displayPhone}`} subtitle="Tick the templates this number may send. The chat, campaigns and automations offer only these on it."
            actions={<><Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button><Button onClick={() => void save()} disabled={saving || !dirty} isLoading={saving}>Save changes</Button></>}
        >
            <UnsavedGuard dirty={dirty} pending={saving} />
            {failed ? <ErrorState variant="inline" title="The templates couldn't be loaded" description={failed} onRetry={() => setAttempt((current) => current + 1)} />
                : !templates ? <div className="space-y-2" aria-hidden><Skeleton className="h-8 w-full" /><Skeleton className="h-8 w-full" /><Skeleton className="h-8 w-full" /></div>
                : !templates.length ? <p className="text-sm text-muted-foreground">This number&apos;s account has no templates yet.</p> : (
                    <div className="space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                            {/* Enter in the find box must not save the window. */}
                            <Input type="search" aria-label="Find a template" placeholder="Find a template" className="min-w-0 flex-1 basis-40" value={term} onChange={(event) => setTerm(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} />
                            <Button type="button" size="sm" variant="outline" onClick={() => setAll(true)}>Tick all</Button>
                            <Button type="button" size="sm" variant="outline" onClick={() => setAll(false)}>Untick all</Button>
                        </div>
                        <p className="text-xs text-muted-foreground" aria-live="polite">{chosen.size} of {templates.length} ticked</p>
                        <ul className="max-h-80 divide-y overflow-y-auto rounded-xl border bg-card">
                            {shown.map((item) => (
                                <li key={item.id} className="flex min-h-8 items-center gap-2 px-3 py-1">
                                    <Checkbox id={`number-template-${item.id}`} checked={chosen.has(item.id)} onCheckedChange={(checked) => setChosen((current) => { const next = new Set(current); if (checked === true) next.add(item.id); else next.delete(item.id); return next; })} />
                                    <Label htmlFor={`number-template-${item.id}`} className="min-w-0 flex-1 truncate font-normal">{templateTitle(item.name)} <span className="text-xs text-muted-foreground">{item.language}</span></Label>
                                    {item.status === "APPROVED" ? null : <StatusBadge tone="neutral">Not approved</StatusBadge>}
                                </li>
                            ))}
                            {!shown.length ? <li className="px-3 py-2 text-sm text-muted-foreground">No template matches.</li> : null}
                        </ul>
                    </div>
                )}
        </StandardDialog>
    );
}
