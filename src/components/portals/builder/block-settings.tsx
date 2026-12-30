"use client";

import { useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, Plus, Trash2 } from "lucide-react";
import { ChoiceList } from "@/components/targets/choice-list";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { blockProps, newId, type PortalLinkTarget, type PortalNode } from "@/lib/portals/blocks";
import { changeNode } from "@/lib/portals/edit";
import { cleanPortalHtml } from "@/lib/portals/html";
import { formatWorkspaceDateTimeInput, workspaceDateTimeInputToIso } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { AssetControl, AssetWindow } from "./assets";
import { useBuilder, useBuilderBase, useBuilderExtras } from "./builder-context";
import { ChoiceControl, Labelled, NumberControl, SwitchControl, TextControl } from "./controls";
import { IconControl } from "./icon-control";
import { LinkControl } from "./link-control";
import { checkProp, newEntry, propFields, type PropField } from "./prop-fields";
import { RichText } from "./rich-text-lazy";

// The settings of the selected block, one control per setting (prop-fields.ts).

type Values = Record<string, unknown>;
type Change = (key: string, value: unknown, more?: Values) => void;

export function BlockSettings({ node }: { node: PortalNode }) {
    const { edit, readOnly } = useBuilderBase(), props = blockProps<Values>(node);
    const change: Change = (key, value, more) => edit((document) => changeNode(document, node.id, (current) => {
        const next: Values = { ...current.props, [key]: value, ...more };
        for (const name of Object.keys(next)) if (next[name] === undefined) delete next[name];
        return { ...current, props: next };
    }), { group: `${node.id}.${key}` });
    const fields = propFields(node.type);
    if (!fields.length) return <p className="text-xs text-muted-foreground">This block has no settings of its own. Change how it looks under &quot;Look&quot;.</p>;
    return <div className="space-y-3">{fields.map((field) => <PropControl key={field.key} field={field} values={props} change={change} disabled={readOnly} scope={node.type} />)}</div>;
}

function PropControl({ field, values, change, disabled, scope }: { field: PropField; values: Values; change: Change; disabled: boolean; scope: string }) {
    const { can } = useBuilderBase(), { options } = useBuilderExtras();
    const document = useBuilder((state) => state.document), value = values[field.key];
    const set = (next: unknown) => change(field.key, next);
    switch (field.kind) {
        case "text": {
            // An optional box that was emptied is not set, rather than an empty address or name.
            const put = (text: string) => set(field.optional && !text.trim() ? undefined : text);
            const check = (text: string) => field.optional && !text.trim() ? null : checkProp(field, text);
            // "Skip to" names are part of an address: spaces and capitals are put right while typing.
            if (field.key === "anchor") return <TextControl label={field.label} help={field.help} value={String(value ?? "")} onChange={(text) => put(slug(text))} check={(text) => check(slug(text))} max={64} disabled={disabled} />;
            return <TextControl label={field.label} help={field.help} value={String(value ?? "")} onChange={put} check={check} long={field.long} max={field.max} disabled={disabled} />;
        }
        case "rich": return <div className="space-y-1"><p className="text-xs font-medium">{field.label}</p><RichText label={field.label} value={String(value ?? "")} onChange={set} disabled={disabled} /></div>;
        case "code": return can.build ? <HtmlControl field={field} value={String(value ?? "")} onChange={set} disabled={disabled} /> : <p className="text-xs text-muted-foreground">Only people who may build portals can change the HTML.</p>;
        case "link": return <LinkControl label={field.label} help={field.help} value={value as PortalLinkTarget | undefined} onChange={set} optional={field.optional} disabled={disabled} />;
        case "asset": return <AssetControl label={field.label} help={field.help} value={value as string | undefined} disabled={disabled}
            onChange={(id, asset) => id || field.optional ? change(field.key, id, asset?.alt && "alt" in values && !values.alt ? { alt: asset.alt } : undefined) : undefined} />;
        case "icon": return <IconControl label={field.label} value={value as string | undefined} onChange={set} optional={field.optional} disabled={disabled} />;
        case "datetime": return <DateTimeControl field={field} value={value as string | undefined} onChange={set} disabled={disabled} />;
        case "switch": return <SwitchControl label={field.label} help={field.help} value={!!value} onChange={set} disabled={disabled} />;
        case "number": return <NumberControl label={field.label} help={field.help} value={value as number | undefined} onChange={set} min={field.min} max={field.max} whole={field.whole} optional={field.optional} disabled={disabled} inline />;
        case "choice": return <ChoiceControl label={field.label} help={field.help} value={value as string | undefined} onChange={(next) => (next !== undefined || field.optional) && set(next)} choices={field.choices} none={field.optional ? (field.key === "looksLike" ? "The same" : "Not set") : undefined} disabled={disabled} />;
        case "several": {
            const chosen = (value as string[] | undefined) ?? [];
            return (
                <fieldset className="space-y-1" disabled={disabled}><legend className="mb-1 text-xs font-medium">{field.label}</legend>
                    {field.choices.map((choice) => <label key={choice.value} className="flex h-7 items-center gap-2 text-xs"><Checkbox checked={chosen.includes(choice.value)} onCheckedChange={(on) => set(field.choices.map((entry) => entry.value).filter((entry) => entry === choice.value ? on === true : chosen.includes(entry)))} />{choice.label}</label>)}
                </fieldset>
            );
        }
        case "form": return <ChoiceControl label={field.label} help={field.help} value={value as string | undefined} onChange={set} choices={document.forms.filter((form) => form.purpose === field.purpose).map((form) => ({ value: form.id, label: form.name }))} none={scope === "enquiryForm" ? undefined : "The first one"} placeholder="Choose a form" disabled={disabled} />;
        case "programme": return <ChoiceControl label={field.label} help={field.help} value={value as string | undefined} onChange={set} choices={programmeChoices(options)} none="Not set" disabled={disabled} />;
        case "programmes": return <div className="space-y-1"><p className="text-xs font-medium">{field.label}</p><ChoiceList label={field.label} options={programmeChoices(options).map((entry) => ({ id: entry.value, label: entry.label }))} value={(value as string[] | undefined) ?? []} onChange={(next) => set(next.length ? next : undefined)} placeholder="Every open programme" />{field.help ? <p className="text-xs text-muted-foreground">{field.help}</p> : null}</div>;
        case "page": return <ChoiceControl label={field.label} help={field.help} value={value as string | undefined} onChange={set} choices={document.pages.filter((page) => page.param === "programme").map((page) => ({ value: page.id, label: page.title }))} none="None" disabled={disabled} />;
        case "part": return <ChoiceControl label={field.label} value={value as string | undefined} onChange={(next) => next && set(next)} choices={document.parts.map((part) => ({ value: part.id, label: part.name }))} placeholder="Choose a shared part" disabled={disabled} />;
        case "items": return <ItemsControl field={field} value={(value as Values[] | undefined) ?? []} onChange={set} disabled={disabled} scope={scope} />;
        case "table": return <TableControl value={(value as Row[] | undefined) ?? []} onChange={set} disabled={disabled} />;
    }
}
const slug = (text: string) => text.normalize("NFKD").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+/, "").toLowerCase().slice(0, 64);
const programmeChoices = (options: ReturnType<typeof useBuilderExtras>["options"]) => (options?.programmes ?? []).map((entry) => ({ value: entry.id, label: entry.university ? `${entry.name} (${entry.university})` : entry.name }));

function HtmlControl({ field, value, onChange, disabled }: { field: PropField; value: string; onChange: (value: string) => void; disabled: boolean }) {
    const kept = cleanPortalHtml(value, "html"), changed = kept.replace(/\s+/g, "") !== value.replace(/\s+/g, "");
    return (
        <div className="space-y-1">
            <TextControl label={field.label} value={value} onChange={onChange} long rows={12} mono max={60000} disabled={disabled} help={'Scripts, forms and frames are taken out. For a picture of this portal write src="asset:" and the id shown under Files.'} />
            {changed ? <p className="text-xs text-status-warning-foreground">Something in here isn&apos;t allowed, or is written another way, and will be changed when it is saved.</p> : null}
        </div>
    );
}
function DateTimeControl({ field, value, onChange, disabled }: { field: PropField; value: string | undefined; onChange: (value: string | undefined) => void; disabled: boolean }) {
    const id = `at-${field.key}`;
    return <Labelled id={id} label={field.label} help="In your workspace's time zone"><Input id={id} type="datetime-local" className="md:text-sm" disabled={disabled} value={value ? formatWorkspaceDateTimeInput(value) : ""} onChange={(event) => { const next = event.target.value ? workspaceDateTimeInputToIso(event.target.value) : undefined; if (next !== null) onChange(next); }} /></Labelled>;
}

/** Up, down and delete for one entry of a list. */
export function EntryButtons({ name, first, last, onMove, onRemove, removable = true, disabled }: { name: string; first: boolean; last: boolean; onMove: (step: -1 | 1) => void; onRemove: () => void; removable?: boolean; disabled?: boolean }) {
    return (
        <span className="flex shrink-0 items-center">
            <Button type="button" size="icon-xs" variant="ghost" aria-label={`Move ${name} up`} disabled={first || disabled} onClick={() => onMove(-1)}><ArrowUp /></Button>
            <Button type="button" size="icon-xs" variant="ghost" aria-label={`Move ${name} down`} disabled={last || disabled} onClick={() => onMove(1)}><ArrowDown /></Button>
            <Button type="button" size="icon-xs" variant="ghost" aria-label={`Delete ${name}`} disabled={!removable || disabled} onClick={onRemove}><Trash2 /></Button>
        </span>
    );
}
export const swapped = <T,>(list: readonly T[], at: number, step: -1 | 1): T[] => { const next = [...list], [entry] = next.splice(at, 1); next.splice(at + step, 0, entry); return next; };

function ItemsControl({ field, value, onChange, disabled, scope }: { field: Extract<PropField, { kind: "items" }>; value: Values[]; onChange: (value: Values[]) => void; disabled: boolean; scope: string }) {
    const [open, setOpen] = useState<string | null>(null), [picking, setPicking] = useState(false);
    const only = field.fields.length === 1 ? field.fields[0] : null, full = value.length >= field.max;
    const add = (entry: Values) => { onChange([...value, entry]); setOpen(String(entry.id)); };
    const start = () => { const entry = newEntry(field.fields, newId()); if (entry) add(entry); else setPicking(true); };
    const wordsOf = (entry: Values, at: number) => String(entry.text || entry.name || entry.label || entry.caption || entry.alt || entry.value || entry.network || "").trim() || `${field.one.charAt(0).toUpperCase()}${field.one.slice(1)} ${at + 1}`;
    return (
        <div className="space-y-1.5">
            <p className="text-xs font-medium">{field.label}</p>
            {value.map((entry, at) => {
                const id = String(entry.id), name = wordsOf(entry, at);
                const change: Change = (key, next, more) => onChange(value.map((other) => { if (other !== entry) return other; const made: Values = { ...other, [key]: next, ...more }; for (const part of Object.keys(made)) if (made[part] === undefined) delete made[part]; return made; }));
                const buttons = <EntryButtons name={name} first={!at} last={at === value.length - 1} removable={value.length > field.min} disabled={disabled} onMove={(step) => onChange(swapped(value, at, step))} onRemove={() => onChange(value.filter((other) => other !== entry))} />;
                if (only) return <div key={id} className="flex items-start gap-1"><div className="min-w-0 flex-1"><PropControl field={{ ...only, ...(only.kind === "text" ? { long: false } : {}) } as PropField} values={entry} change={change} disabled={disabled} scope={scope} /></div><div className="pt-5">{buttons}</div></div>;
                return (
                    <div key={id} className="rounded-md border">
                        <div className="flex items-center"><button type="button" aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)} className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><ChevronDown className={cn("size-3.5 shrink-0 text-muted-foreground", open !== id && "-rotate-90")} aria-hidden /><span className="truncate">{name}</span></button>{buttons}</div>
                        {open === id ? <div className="space-y-3 border-t p-2">{field.fields.map((part) => <PropControl key={part.key} field={part} values={entry} change={change} disabled={disabled} scope={scope} />)}</div> : null}
                    </div>
                );
            })}
            <Button type="button" size="xs" variant="outline" disabled={full || disabled} onClick={start}><Plus />Add {field.one}</Button>
            {full ? <p className="text-xs text-muted-foreground">{field.max} is the most.</p> : null}
            {picking ? <AssetWindow open kind="IMAGE" onClose={() => setPicking(false)} onPick={(asset) => add({ id: newId(), assetId: asset.id, alt: asset.alt })} /> : null}
        </div>
    );
}

type Row = { id: string; cells: string[] };
function TableControl({ value, onChange, disabled }: { value: Row[]; onChange: (value: Row[]) => void; disabled: boolean }) {
    const width = Math.max(1, ...value.map((row) => row.cells.length));
    const cells = (row: Row) => Array.from({ length: width }, (_, at) => row.cells[at] ?? "");
    return (
        <div className="space-y-1.5">
            <p className="text-xs font-medium">Cells</p>
            <div className="max-w-full overflow-x-auto rounded-md border">
                <table className="text-xs"><tbody>
                    {value.map((row, at) => (
                        <tr key={row.id} className="border-b last:border-b-0">
                            {cells(row).map((cell, column) => <td key={column} className="border-r p-0"><input aria-label={`Row ${at + 1}, column ${column + 1}`} value={cell} maxLength={600} disabled={disabled} onChange={(event) => onChange(value.map((other) => other === row ? { ...other, cells: cells(row).map((words, index) => index === column ? event.target.value : words) } : other))} className="h-8 w-24 bg-transparent px-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" /></td>)}
                            <td className="p-0"><EntryButtons name={`row ${at + 1}`} first={!at} last={at === value.length - 1} removable={value.length > 1} disabled={disabled} onMove={(step) => onChange(swapped(value, at, step))} onRemove={() => onChange(value.filter((other) => other !== row))} /></td>
                        </tr>
                    ))}
                </tbody></table>
            </div>
            <div className="flex flex-wrap gap-1">
                <Button type="button" size="xs" variant="outline" disabled={disabled || value.length >= 100} onClick={() => onChange([...value, { id: newId(), cells: Array.from({ length: width }, () => "") }])}><Plus />Add row</Button>
                <Button type="button" size="xs" variant="outline" disabled={disabled || width >= 12} onClick={() => onChange(value.map((row) => ({ ...row, cells: [...cells(row), ""] })))}><Plus />Add column</Button>
                <Button type="button" size="xs" variant="ghost" disabled={disabled || width <= 1} onClick={() => onChange(value.map((row) => ({ ...row, cells: cells(row).slice(0, -1) })))}>Delete last column</Button>
            </div>
        </div>
    );
}
