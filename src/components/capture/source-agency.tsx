"use client";

import { useEffect, useState } from "react";
import { Mail, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { FormField } from "@/components/common/form-field";
import { Section } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { apiFetch } from "@/lib/api";
import { AGENCY_SHOW_LABELS, AGENCY_SHOWS } from "@/lib/capture/sources";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { ContactShown } from "@/lib/server/capture/agency-page";
import { CopyValue } from "./copy-value";
import { API, send, words } from "./shared";
import type { PartProps } from "./source-setup";

/** The agency's own page: who may open it and what it shows of the leads they brought. */
export function SourceAgency({ source, draft, onChange, disabled }: PartProps) {
    const confirm = useConfirm(), { settings } = draft, path = `${API}/${source.id}/people`;
    const [page, setPage] = useState<{ people: ContactShown[]; address: string } | null>(null), [failed, setFailed] = useState(false), [adding, setAdding] = useState<{ email: string; name: string } | null>(null), [busy, setBusy] = useState<string | null>(null), [failure, setFailure] = useState<string | null>(null);
    useEffect(() => { apiFetch<{ people: ContactShown[]; address: string }>(path).then(setPage, () => setFailed(true)); }, [path]);
    const invite = async (person: { email: string; name: string | null }, key: string) => {
        setBusy(key); setFailure(null);
        try {
            const { sent, people } = await apiFetch<{ sent: boolean; people: ContactShown[] }>(path, send("POST", person));
            setPage((now) => now && { ...now, people }); setAdding(null);
            if (sent) toast.success(`Link sent to ${person.email}`); else toast.warning("The person is added, but the email couldn't be sent. Check your email settings, then send the link again.");
        } catch (error) { if (key === "add") setFailure(words(error, "The person couldn't be added.")); else toast.error(words(error, "The link couldn't be sent.")); } finally { setBusy(null); }
    };
    const remove = async (person: ContactShown) => {
        if (!(await confirm({ title: `Remove ${person.name ?? person.email}?`, description: "They can't open the page any more, from now on. What they sent stays.", confirmLabel: "Remove", destructive: true }))) return;
        setBusy(person.id);
        try { const { people } = await apiFetch<{ people: ContactShown[] }>(`${path}/${person.id}`, { method: "DELETE" }); setPage((now) => now && { ...now, people }); toast.success("Person removed"); } catch (error) { toast.error(words(error, "The person couldn't be removed.")); } finally { setBusy(null); }
    };
    return (
        <Card className="max-w-5xl gap-0 px-4 py-1">
            <Section layout="split" title="Their page" description="The agency uploads files here and sees what became of its leads. They sign in with a link by email, without a password. They are no users of the CRM.">
                {page ? <CopyValue id="agency-address" label="Address" value={page.address} /> : <p className="text-sm text-muted-foreground">{failed ? "The page's people couldn't be loaded. Reload the page." : "Loading…"}</p>}
            </Section>
            <Section layout="split" title="What it shows" description="Of the new leads they brought. For a person you had already they only see that.">
                <div className="grid gap-2 text-sm sm:grid-cols-2">
                    {AGENCY_SHOWS.map((show) => <label key={show} className="flex items-center gap-2"><Checkbox checked={settings.shows.includes(show)} disabled={disabled} onCheckedChange={(on) => onChange({ ...draft, settings: { ...settings, shows: AGENCY_SHOWS.filter((item) => (item === show ? on === true : settings.shows.includes(item))) } })} />{AGENCY_SHOW_LABELS[show]}</label>)}
                </div>
            </Section>
            <Section layout="split" title="People" actions={<Button variant="outline" disabled={!page} onClick={() => { setFailure(null); setAdding({ email: "", name: "" }); }}>Add person</Button>}>
                {page?.people.length ? (
                    <div className="overflow-hidden rounded-lg border">
                        <Table>
                            <TableHeader><TableRow><TableHead className="w-1/2 max-md:w-full">Email</TableHead><TableHead className="max-md:hidden">Name</TableHead><TableHead className="max-md:hidden">Last signed in</TableHead><TableHead className="w-20"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                            <TableBody>{page.people.map((person) => (
                                <TableRow key={person.id}>
                                    <TableCell className="max-w-0 truncate font-medium" title={person.email}>{person.email}</TableCell><TableCell className="max-md:hidden">{person.name ?? "—"}</TableCell><TableCell className="whitespace-nowrap max-md:hidden">{person.lastSeenAt ? formatWorkspaceDateTime(person.lastSeenAt) : "Not yet"}</TableCell>
                                    <TableCell><div className="flex justify-end gap-1">
                                        <Button variant="ghost" size="icon" className="size-7 max-md:size-10" disabled={busy === person.id} aria-label={`Send ${person.email} a new link`} title="Send a new link" onClick={() => void invite(person, person.id)}><Mail className="size-4" aria-hidden /></Button>
                                        <Button variant="ghost" size="icon" className="size-7 max-md:size-10" disabled={busy === person.id} aria-label={`Remove ${person.email}`} onClick={() => void remove(person)}><Trash2 className="size-4" aria-hidden /></Button>
                                    </div></TableCell>
                                </TableRow>
                            ))}</TableBody>
                        </Table>
                    </div>
                ) : page ? <p className="text-sm text-muted-foreground">Nobody yet. Whoever you add gets an email with the link.</p> : null}
            </Section>
            {adding ? (
                <StandardDialog open maxWidth="xs" onClose={() => setAdding(null)} title="Add person" subtitle="They get an email with a link to the page." actions={<><Button variant="outline" onClick={() => setAdding(null)} disabled={busy === "add"}>Cancel</Button><Button isLoading={busy === "add"} disabled={!adding.email.trim()} onClick={() => void invite({ email: adding.email, name: adding.name || null }, "add")}>Add person</Button></>}>
                    <UnsavedGuard dirty={!!(adding.email || adding.name)} pending={busy === "add"} />
                    <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (adding.email.trim()) void invite({ email: adding.email, name: adding.name || null }, "add"); }}>
                        <FormField id="person-email" label="Email" required error={failure}><Input type="email" autoFocus maxLength={254} value={adding.email} onChange={(event) => setAdding({ ...adding, email: event.target.value })} /></FormField>
                        <FormField id="person-name" label="Name"><Input maxLength={120} value={adding.name} onChange={(event) => setAdding({ ...adding, name: event.target.value })} /></FormField>
                        <button type="submit" hidden aria-hidden tabIndex={-1} />
                    </form>
                </StandardDialog>
            ) : null}
        </Card>
    );
}
