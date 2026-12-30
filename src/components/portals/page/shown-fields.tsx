"use client";

import { ArrowDown, ArrowUp, X } from "lucide-react";
import { Section } from "@/components/common/section";
import { ChoiceList } from "@/components/targets/choice-list";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { packOf } from "@/lib/portals/packs";
import type { PortalSettings } from "@/lib/portals/settings";
import type { PortalOptions } from "../portal-api";

type Shown = PortalSettings["shownFields"];
const MOST = 20;

/** Fields of the CRM a person sees on their own page. None unless somebody chose them. */
export function ShownFieldsSection({ packKey, one, value, options, off, onChange }: { packKey: string; one: string; value: Shown; options: PortalOptions; off: boolean; onChange: (value: Shown) => void }) {
    const { record } = packOf(packKey), name = record === "application" ? "Application" : "Opportunity", fields = new Map<string, { label: string; from: string }>();
    // Programmes can have a field of the same key: it is one choice, and each person sees that of their own programme.
    for (const field of options.recordFields?.[record] ?? []) if (!fields.has(`${record}.custom.${field.key}`)) fields.set(`${record}.custom.${field.key}`, { label: field.label, from: name });
    for (const field of options.leadFields ?? []) fields.set(field.key.startsWith("lead.") ? field.key : `lead.custom.${field.key}`, { label: field.label, from: "Lead" });
    const move = (at: number, by: number) => { const next = [...value]; [next[at], next[at + by]] = [next[at + by], next[at]]; onChange(next); };
    return (
        <Section title="Fields of the CRM they see" description={`With the status of their ${one}, and in its PDF. They only read them, and an empty field isn't shown. Choose nothing that is meant for your team only.`}>
            <div className="max-w-3xl space-y-2">
                {value.length ? (
                    <Table className="min-w-[560px]">
                        <TableHeader><TableRow><TableHead>Field</TableHead><TableHead className="w-64">Name they see</TableHead><TableHead className="w-28"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                        <TableBody autoPage={false}>{value.map((entry, at) => {
                            const known = fields.get(entry.field), label = known?.label ?? "Field that is gone or hidden from you";
                            return (
                                <TableRow key={entry.field}>
                                    <TableCell><span className="font-medium">{label}</span>{known ? <span className="block text-xs text-muted-foreground">{known.from}</span> : null}</TableCell>
                                    <TableCell><Input aria-label={`Name people see for ${label}`} value={entry.label ?? ""} placeholder={known?.label} maxLength={120} disabled={off} onChange={(event) => onChange(value.map((other) => (other === entry ? { field: entry.field, ...(event.target.value ? { label: event.target.value } : {}) } : other)))} /></TableCell>
                                    <TableCell>{off ? null : (
                                        <span className="flex justify-end">
                                            <Button type="button" size="icon-xs" variant="ghost" disabled={at === 0} aria-label={`Move ${label} up`} title="Move up" onClick={() => move(at, -1)}><ArrowUp /></Button>
                                            <Button type="button" size="icon-xs" variant="ghost" disabled={at === value.length - 1} aria-label={`Move ${label} down`} title="Move down" onClick={() => move(at, 1)}><ArrowDown /></Button>
                                            <Button type="button" size="icon-xs" variant="ghost" aria-label={`Take ${label} away`} title="Take away" onClick={() => onChange(value.filter((other) => other !== entry))}><X /></Button>
                                        </span>
                                    )}</TableCell>
                                </TableRow>
                            );
                        })}</TableBody>
                    </Table>
                ) : <p className="text-sm text-muted-foreground">None. People see nothing of these fields.</p>}
                {off ? null : fields.size ? (
                    <div className="max-w-md">
                        <ChoiceList label="Fields people see" placeholder="Choose fields" options={[...fields].map(([id, field]) => ({ id, label: `${field.label} (${field.from})` }))} value={value.map((entry) => entry.field)}
                            onChange={(ids) => onChange(ids.slice(0, MOST).map((id) => value.find((entry) => entry.field === id) ?? { field: id }))} />
                    </div>
                ) : <p className="text-xs text-muted-foreground">Your workspace has no own fields for these records yet. Add them under Settings, Objects & fields.</p>}
            </div>
        </Section>
    );
}
