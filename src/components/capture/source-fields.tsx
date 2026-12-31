"use client";

import { useEffect, useMemo, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { LEAVE_OUT, matchFields, plainName, targetFields, type SourceSettings, type TargetField } from "@/lib/capture/sources";
import { apiFetch } from "@/lib/api";
import type { MetaForm } from "@/lib/server/capture/meta";
import { API } from "./shared";
import type { PartProps } from "./source-setup";
import { TryWindow } from "./try-window";

const BY_NAME = "BY_NAME", GROUPS: TargetField["group"][] = ["Lead", "Opportunity", "Other"];
function Targets({ fields }: { fields: TargetField[] }) {
    return <>{GROUPS.map((group) => { const own = fields.filter((field) => field.group === group); return own.length ? <SelectGroup key={group}><SelectLabel>{group}</SelectLabel>{own.map((field) => <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>)}</SelectGroup> : null; })}</>;
}
const same = (a: string, b: string) => (plainName(a) || a) === (plainName(b) || b);

/** Which of the sender's fields goes where, and values that every lead of the source gets. */
export function SourceFields({ source, options, draft, onChange, disabled }: PartProps) {
    const { settings } = draft, set = (patch: Partial<SourceSettings>) => onChange({ ...draft, settings: { ...settings, ...patch } });
    const [adding, setAdding] = useState(""), [trying, setTrying] = useState(false);
    // The questions of Meta's forms, so that they can be matched before the first lead comes.
    const [questions, setQuestions] = useState<string[]>([]), pageId = settings.page?.id, chosen = settings.forms.map((form) => form.id).join();
    useEffect(() => {
        if (source.kind !== "META" || !draft.connectionId || !pageId) return;
        let left = false;
        apiFetch<{ forms: MetaForm[] }>(`${API}/connections/${draft.connectionId}/forms?page=${pageId}`).then(({ forms }) => { if (!left) setQuestions([...new Set(forms.filter((form) => !chosen || chosen.split(",").includes(form.id)).flatMap((form) => form.questions))]); }, () => undefined);
        return () => { left = true; };
    }, [source.kind, draft.connectionId, pageId, chosen]);
    const type = settings.makes === "BOTH" ? options.types.find((item) => item.id === settings.typeId) : undefined;
    const fields = useMemo(() => targetFields(options.leadFields, type ? type.fields : null), [options.leadFields, type]);
    // What the sender used, what the forms ask, and what was matched by hand; each name once.
    const names = useMemo(() => [...source.seenFields, ...questions, ...settings.mapping.map((item) => item.from)].filter((name, index, all) => all.findIndex((other) => same(other, name)) === index), [source.seenFields, questions, settings.mapping]);
    const matched = matchFields(names, settings, fields), automatic = matchFields(names, { mapping: [] }, fields), label = (key: string | null) => fields.find((field) => field.key === key)?.label;
    const choose = (from: string, to: string) => { const rest = settings.mapping.filter((item) => !same(item.from, from)); set({ mapping: to === BY_NAME ? rest : [...rest, { from, to }] }); };
    const add = () => { const name = adding.trim(); if (!name) return; if (!names.some((item) => same(item, name))) set({ mapping: [...settings.mapping, { from: name.slice(0, 200), to: automatic.find((item) => same(item.from, name))?.to ?? LEAVE_OUT }] }); setAdding(""); };
    const fixable = fields.filter((field) => field.group !== "Other");
    return (
        <div className="space-y-4">
            <div className="flex max-w-3xl items-center justify-between gap-3">
                <p className="min-w-0 text-sm text-muted-foreground">Fields with a usual name are matched by themselves. Match the others here once, for all leads to come.</p>
                <Button variant="outline" onClick={() => setTrying(true)}>Try it out</Button>
            </div>
            <Card className="max-w-3xl gap-0 overflow-hidden py-0">
                {matched.length ? (
                    <Table>
                        <TableHeader><TableRow><TableHead>What they send</TableHead><TableHead className="w-72 max-md:w-48">Goes to</TableHead></TableRow></TableHeader>
                        <TableBody>
                            {matched.map((item, index) => {
                                const own = settings.mapping.some((entry) => same(entry.from, item.from)), guess = label(automatic[index].to);
                                return (
                                    <TableRow key={item.from}>
                                        <TableCell className="max-w-0 truncate" title={item.from}>{item.from}</TableCell>
                                        <TableCell>
                                            <Select value={own ? item.to ?? "" : BY_NAME} disabled={disabled} onValueChange={(to) => choose(item.from, to)}>
                                                <SelectTrigger className="w-full" aria-label={`Where ${item.from} goes`}><SelectValue placeholder="Choose again" /></SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value={BY_NAME}>{guess ? `${guess} (by its name)` : "Not matched yet"}</SelectItem>
                                                    <SelectItem value={LEAVE_OUT}>Leave out</SelectItem>
                                                    <Targets fields={fields} />
                                                </SelectContent>
                                            </Select>
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                ) : <EmptyState variant="inline" title="No fields known yet" description="They appear here with the first lead. You can also add the names you expect." />}
                <form className="flex items-center gap-2 border-t p-2" onSubmit={(event) => { event.preventDefault(); add(); }}>
                    <Input value={adding} maxLength={200} disabled={disabled} aria-label="Name of a field they send" placeholder="Name of a field they send" onChange={(event) => setAdding(event.target.value)} />
                    <Button type="submit" variant="outline" disabled={disabled || !adding.trim()}><Plus className="size-4" aria-hidden />Add</Button>
                </form>
            </Card>
            <div className="max-w-3xl space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div><h2 className="text-sm font-semibold">The same for every lead</h2><p className="text-xs text-muted-foreground">Goes before what the sender says.</p></div>
                    <Button variant="outline" disabled={disabled || settings.fixed.length >= 30} onClick={() => { const free = fixable.find((field) => !settings.fixed.some((item) => item.to === field.key) && !["name", "phone", "email"].includes(field.key)); if (free) set({ fixed: [...settings.fixed, { to: free.key, value: "" }] }); }}><Plus className="size-4" aria-hidden />Add value</Button>
                </div>
                {settings.fixed.map((item, index) => {
                    const change = (patch: Partial<typeof item>) => set({ fixed: settings.fixed.map((entry, at) => (at === index ? { ...entry, ...patch } : entry)) });
                    return (
                        <div key={index} className="flex items-center gap-2">
                            <Select value={item.to} disabled={disabled} onValueChange={(to) => change({ to })}><SelectTrigger className="w-56 shrink-0 max-md:w-36" aria-label="Field"><SelectValue placeholder="Field" /></SelectTrigger><SelectContent><Targets fields={fixable} /></SelectContent></Select>
                            <Input value={item.value} maxLength={500} disabled={disabled} aria-label={`Value of ${label(item.to) ?? "the field"}`} placeholder="Value" onChange={(event) => change({ value: event.target.value })} />
                            <Button variant="ghost" size="icon" disabled={disabled} aria-label={`Remove ${label(item.to) ?? "the value"}`} onClick={() => set({ fixed: settings.fixed.filter((_, at) => at !== index) })}><Trash2 className="size-4" aria-hidden /></Button>
                        </div>
                    );
                })}
            </div>
            {trying ? <TryWindow id={source.id} names={names} settings={{ ...settings, fixed: settings.fixed.filter((item) => item.value.trim()) }} onClose={() => setTrying(false)} /> : null}
        </div>
    );
}
