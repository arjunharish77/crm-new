"use client";

import { useEffect, useRef, useState } from "react";
import { Paperclip } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { OfferEndInputs, PlaceInputs, placeIsEmpty } from "@/components/whatsapp/blank-inputs";
import { TemplatePreview } from "@/components/whatsapp/chat-composer";
import { apiFetch } from "@/lib/api";
import { BLANK_SOURCE, isMergeSource, NO_DEFAULT, STANDARD_MERGE_FIELDS, type BlankSetting, type MergeField, type MergeGroup } from "@/lib/whatsapp/blanks";
import { checkFile, FILE_ERRORS, fileSize, HEADER_FILE_HELP, headerAccept, headerFileFits } from "@/lib/whatsapp/files";
import { expiryWords, locationValue, type LocationValue, type TemplateComponent, type TemplateField } from "@/lib/whatsapp/templates";
import type { AdminTemplate } from "./types";

const GROUPS: MergeGroup[] = ["Portal", "Lead", "Opportunity", "Lead's owner", "Sender", "Workspace"];

/** Every field a blank can read: the built-in ones at once, the workspace's custom fields when they arrive. */
export function useMergeFields(): { fields: readonly MergeField[]; loaded: boolean } {
    const [found, setFound] = useState<MergeField[] | null>(null);
    useEffect(() => {
        let stale = false;
        apiFetch<{ fields: MergeField[] }>("/communications/whatsapp/templates?for=fields").then((result) => {
            if (!stale && Array.isArray(result?.fields)) setFound(result.fields.filter((field) => BLANK_SOURCE.test(field.source)));
        }, () => undefined);
        return () => { stale = true; };
    }, []);
    return { fields: found ?? STANDARD_MERGE_FIELDS, loaded: found !== null };
}

/** The setting a blank has when nothing was chosen for it: no default, and people can't change it. */
export const UNSET_BLANK: BlankSetting = { source: NO_DEFAULT, editable: false };

/** A blank's setting as the preview shows it: fixed words, a field in [brackets], a file by its name, a place, an offer's end. */
export function sampleValue(setting: BlankSetting | undefined, name: (source: string) => string): unknown {
    if (!setting) return "";
    if (setting.source === "text") return setting.value ?? "";
    if (setting.source === "file") return setting.file?.fileName ?? "";
    if (setting.source === "location") return locationValue(setting.location) ?? "";
    if (setting.source === "after" || setting.source === "at") return `${setting.source}:${setting.value ?? ""}`;
    return isMergeSource(setting.source) ? `[${name(setting.source)}]` : "";
}

/** What is wrong with the settings as typed, in words; null when they can be saved. A half-typed place or offer end is the usual case. */
export function blankSettingsProblem(fields: TemplateField[], variables: Record<string, BlankSetting>): string | null {
    for (const field of fields) {
        const setting = variables[field.key];
        if (!setting) continue;
        if (setting.source === "text" && !setting.value?.trim()) return `${field.label}: write the text, or choose something else.`;
        if (setting.source === "text" && field.maxLength && setting.value!.trim().length > field.maxLength) return `${field.label}: WhatsApp takes up to ${field.maxLength} characters here.`;
        if (setting.source === "location" && !locationValue(setting.location)) return `${field.label}: give the latitude and the longitude as numbers, such as 12.9716 and 77.5946.`;
        if ((setting.source === "after" || setting.source === "at") && !expiryWords(`${setting.source}:${setting.value ?? ""}`)) return `${field.label}: ${setting.source === "after" ? "give a number of hours or days, up to 90 days." : "choose the date and the time."}`;
    }
    return null;
}

const address = (templateId: string, key: string) => `/api/communications/whatsapp/templates/${templateId}/files?key=${encodeURIComponent(key)}`;

/** A heading's default file (W15): shown by name, replaced by choosing another. It is saved at once, on its own. */
function FileRow({ field, setting, templateId, onSaved }: { field: TemplateField; setting: BlankSetting | undefined; templateId: string; onSaved: (template: AdminTemplate) => void }) {
    const picker = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState(false);
    const media = field.media ?? "DOCUMENT";
    const file = setting?.source === "file" ? setting.file : undefined;
    const upload = async (chosen: File | undefined) => {
        if (!chosen) return;
        const check = checkFile(chosen.name, chosen.size);
        if (!check.ok) { toast.error(FILE_ERRORS[check.code]); return; }
        if (!headerFileFits(media, check.type.mimeType, check.type.kind)) { toast.error(`This place takes another type of file. ${HEADER_FILE_HELP[media]}`); return; }
        setBusy(true);
        try {
            // apiFetch speaks JSON only; a file goes as a form.
            const form = new FormData();
            form.set("key", field.key);
            form.set("file", chosen);
            const response = await fetch(`/api/communications/whatsapp/templates/${templateId}/files`, { method: "POST", body: form });
            const answer = await response.json().catch(() => null);
            if (!response.ok) throw new Error(answer?.code === "USER_MESSAGE" ? answer.message : response.status === 413 ? FILE_ERRORS.FILE_TOO_LARGE : "The file couldn't be saved. Try again.");
            onSaved(answer as AdminTemplate);
            toast.success("File saved");
        } catch (error) {
            toast.error((error as Error)?.message || "The file couldn't be saved");
        } finally {
            setBusy(false);
        }
    };
    return (
        <div className="space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
                <p className="flex min-w-0 flex-1 basis-48 items-center gap-1.5 rounded-md bg-muted px-2 py-1.5 text-sm">
                    <Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    {file ? <a href={address(templateId, field.key)} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate font-medium hover:underline">{file.fileName}</a> : <span className="min-w-0 flex-1 text-muted-foreground">No file yet</span>}
                    {file ? <span className="shrink-0 text-xs text-muted-foreground">{fileSize(file.size)}</span> : null}
                </p>
                <input ref={picker} type="file" accept={headerAccept(media)} className="hidden" aria-label={`File for ${field.label}`} onChange={(event) => { void upload(event.target.files?.[0]); event.target.value = ""; }} />
                <Button type="button" size="sm" variant="outline" isLoading={busy} disabled={busy} onClick={() => picker.current?.click()}>{file ? "Replace" : "Choose a file"}</Button>
            </div>
            <p className="text-xs text-muted-foreground">{HEADER_FILE_HELP[media]} Saved as soon as it is chosen.</p>
        </div>
    );
}

/**
 * What fills each blank of a template (W12), with the result below.
 * `lockable` (Settings › Templates, and writing a new template): a blank can be left without a default
 * and has the switch "Users may change this value". Without it (the automation step): every blank needs
 * a choice, and nobody is asked.
 * Since W15 a blank can also be a heading's picture, video or file (`templateId` and `onFileSaved`: the
 * file is uploaded and saved at once), a place, or the end of a limited-time offer; a carousel's blanks
 * are shown card by card. In the automation step those three kinds are the template's own (`own`) and are
 * only named here.
 */
export function TemplateBlanks({ template, variables, onChange, lockable, examples, onExamplesChange, hidePreview, templateId, onFileSaved, own, extra }: {
    template: { components: TemplateComponent[]; fields: TemplateField[]; category?: string }; variables: Record<string, BlankSetting>; onChange: (variables: Record<string, BlankSetting>) => void; lockable?: boolean;
    /** In the template builder: an example for each blank, which Meta reviews the template with. */
    examples?: Record<string, string>; onExamplesChange?: (examples: Record<string, string>) => void; hidePreview?: boolean;
    templateId?: string; onFileSaved?: (template: AdminTemplate) => void;
    /** The template's own settings, for the blanks the automation step doesn't choose. */
    own?: Record<string, BlankSetting>;
    /** More fields to choose from: in an automation that a portal starts, that portal's details. */
    extra?: readonly MergeField[];
}) {
    const { fields, loaded } = useMergeFields(), merge = extra?.length ? [...extra, ...fields] : fields;
    const labels = new Map(merge.map((item) => [item.source, item.label]));
    const name = (source: string) => labels.get(source) ?? (source.startsWith("portal.") ? "A portal detail this trigger doesn't have" : loaded ? "Removed field" : source.slice(source.indexOf(".") + 1));
    const change = (key: string, patch: Partial<BlankSetting>) => {
        const current = variables[key] ?? (lockable ? UNSET_BLANK : { source: "" });
        const next: BlankSetting = { ...current, ...patch };
        // Words belong to "the same text", a fallback to a field: neither is kept for the other.
        if (next.source !== "text" && next.source !== "after" && next.source !== "at") delete next.value;
        if (!isMergeSource(next.source)) delete next.fallback;
        if (next.source !== "location") delete next.location;
        onChange({ ...variables, [key]: next });
    };
    const choose = (key: string, source: string) => change(key, source === "text" ? { source, value: variables[key]?.value ?? "" } : { source });
    const shown = { ...(own ?? {}), ...variables };
    const sample = Object.fromEntries(template.fields.map((field) => [field.key, sampleValue(shown[field.key], name)]));
    const toggle = (field: TemplateField, title: string) => (lockable ? (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Switch size="sm" aria-label={`${title}: users may change this value`} checked={variables[field.key]?.editable === true} onCheckedChange={(editable) => change(field.key, { editable })} />
            Users may change this value
        </label>
    ) : null);
    return (
        <div className="space-y-3">
            {template.fields.map((field, index) => {
                const variable = variables[field.key];
                const title = field.label.charAt(0).toUpperCase() + field.label.slice(1);
                const id = `blank-${field.key}`;
                const kind = field.kind ?? "text";
                // A carousel's blanks, card by card.
                const cardHead = field.card !== undefined && template.fields[index - 1]?.card !== field.card ? <p className="border-t pt-2 text-xs font-semibold text-muted-foreground">Card {field.card + 1}</p> : null;
                if (kind === "file" || kind === "location" || kind === "expiry") {
                    const setting = own ? own[field.key] : variable;
                    const stuck = lockable && (setting?.source ?? NO_DEFAULT) === NO_DEFAULT && variable?.editable !== true;
                    if (!lockable) {
                        // The automation step: the template's own file, place or offer end, named, not chosen here.
                        const words = setting?.source === "file" ? setting.file?.fileName : setting?.source === "location" ? [setting.location?.name, setting.location?.address].filter(Boolean).join(" · ") || "the place set on the template" : expiryWords(`${setting?.source}:${setting?.value ?? ""}`);
                        return <div key={field.key} className="space-y-1">{cardHead}<p className="text-sm font-medium">{title}</p><p className={words ? "text-xs text-muted-foreground" : "text-xs text-status-warning-foreground"}>{words ? `The template's own: ${words}. Change it in Settings › WhatsApp › Templates.` : "Not set on the template yet. Set it in Settings › WhatsApp › Templates before this automation goes live."}</p></div>;
                    }
                    return (
                        <div key={field.key} className="space-y-1">
                            {cardHead}
                            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1"><p className="text-sm font-medium">{title}</p>{toggle(field, title)}</div>
                            {kind === "file" ? (templateId && onFileSaved ? <FileRow field={field} setting={variable} templateId={templateId} onSaved={onFileSaved} /> : <p className="text-xs text-muted-foreground">The file is chosen after the template is saved.</p>)
                                : kind === "location" ? <PlaceInputs label={title} value={JSON.stringify(variable?.location ?? {})} onChange={(json) => change(field.key, placeIsEmpty(json) ? { source: NO_DEFAULT } : { source: "location", location: JSON.parse(json) as LocationValue })} />
                                : <><OfferEndInputs allowNone label={title} value={variable?.source === "after" || variable?.source === "at" ? `${variable.source}:${variable.value ?? ""}` : ""} onChange={(next) => { const found = /^(after|at):(.*)$/.exec(next); change(field.key, found ? { source: found[1], value: found[2] } : { source: NO_DEFAULT }); }} /><p className="text-xs text-muted-foreground">A date and time is in the workspace&apos;s time zone. A campaign can&apos;t be launched once it has passed.</p></>}
                            {stuck ? <p className="text-xs text-status-warning-foreground">Nobody can fill this yet: {kind === "file" ? "choose a file" : kind === "location" ? "give the place" : "choose when the offer ends"}, or let users change it.</p> : null}
                        </div>
                    );
                }
                const source = variable?.source ?? (lockable ? NO_DEFAULT : "");
                const merged = isMergeSource(source) && !!source;
                const unknown = merged && !labels.has(source);
                const stuck = lockable && source === NO_DEFAULT && variable?.editable !== true;
                return (
                    <div key={field.key} className="space-y-1">
                        {cardHead}
                        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                            <Label htmlFor={id}>{title}</Label>
                            {kind === "code" ? null : toggle(field, title)}
                        </div>
                        <div className="grid items-start gap-2 sm:grid-cols-2">
                            <Select value={source} onValueChange={(next) => choose(field.key, next)}>
                                <SelectTrigger id={id} className="w-full"><SelectValue placeholder="Choose what fills it" /></SelectTrigger>
                                <SelectContent>
                                    {lockable ? <SelectItem value={NO_DEFAULT}>No default</SelectItem> : null}
                                    <SelectItem value="text">The same text every time</SelectItem>
                                    {GROUPS.map((group) => {
                                        const items = merge.filter((item) => item.group === group);
                                        return items.length ? <SelectGroup key={group}><SelectLabel>{group}</SelectLabel>{items.map((item) => <SelectItem key={item.source} value={item.source}>{item.label}</SelectItem>)}</SelectGroup> : null;
                                    })}
                                    {unknown ? <SelectItem value={source}>{name(source)}</SelectItem> : null}
                                </SelectContent>
                            </Select>
                            {source === "text" ? <Input aria-label={`Text for ${field.label}`} placeholder="The words to send" value={variable?.value ?? ""} maxLength={field.maxLength ?? 1024} onChange={(event) => change(field.key, { value: event.target.value })} />
                                : merged ? <Input aria-label={`Text for ${field.label} when the field is empty`} placeholder="If the field is empty, send…" value={variable?.fallback ?? ""} maxLength={field.maxLength ?? 1024} onChange={(event) => change(field.key, { fallback: event.target.value })} />
                                : lockable ? <p className={stuck ? "self-center text-xs text-status-warning-foreground" : "self-center text-xs text-muted-foreground"}>{stuck ? "Nobody can fill this blank yet: choose a default, or let users change it." : "The person sending types it."}</p> : null}
                        </div>
                        {field.maxLength ? <p className="text-xs text-muted-foreground">WhatsApp takes up to {field.maxLength} characters here. A lead whose value is longer is left out.</p> : null}
                        {kind === "code" ? <p className="text-xs text-muted-foreground">Choose the field that holds the code. The code is never shown in the chat, the Activity tab, notifications or this automation&apos;s history: they say &quot;Login code sent&quot;.</p> : null}
                        {onExamplesChange ? <Input aria-label={`Example for ${field.label}`} placeholder="An example for Meta's review, such as a first name" value={examples?.[field.key] ?? ""} maxLength={200} onChange={(event) => onExamplesChange({ ...examples, [field.key]: event.target.value })} /> : null}
                    </div>
                );
            })}
            {template.fields.some((field) => /^(sender|opportunity)\./.test(variables[field.key]?.source ?? "")) ? (
                <p className="text-xs text-muted-foreground">Sender: the person sending; for a campaign or an automation, the lead&apos;s owner. Opportunity: the one the message is about; else the lead&apos;s open one (the sender chooses when there are several).</p>
            ) : null}
            {hidePreview ? null : <TemplatePreview template={template} values={sample} address={templateId ? (blank) => address(templateId, blank) : undefined} />}
        </div>
    );
}
