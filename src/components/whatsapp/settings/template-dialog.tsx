"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { UnsavedGuard, differs } from "@/app/dashboard/settings/components/unsaved-guard";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { TemplatePreview, templateTitle } from "@/components/whatsapp/chat-composer";
import { apiFetch } from "@/lib/api";
import { blankRules, type BlankSetting } from "@/lib/whatsapp/blanks";
import { blankSettingsProblem, sampleValue, TemplateBlanks, useMergeFields } from "./template-blanks";
import type { AdminTemplate, NumberRow } from "./types";

/** Each blank as the window opens it: what it does today, also for a template set up before values could be locked. */
function settingsOf(template: AdminTemplate): Record<string, BlankSetting> {
    return Object.fromEntries(blankRules({ components: template.components, category: template.category, variables: template.variables, legacyBlanks: template.setup === "OLD_RULE" }).map((rule) => [rule.key, {
        // A heading's file and place and an offer's end (W15) keep what they hold; `value` is also an offer's "48h" or date and time.
        source: rule.source, ...(rule.source === "text" || rule.kind === "expiry" ? { value: rule.value } : {}), ...(rule.fallback ? { fallback: rule.fallback } : {}),
        ...(rule.file ? { file: rule.file } : {}), ...(rule.location ? { location: rule.location } : {}), editable: rule.editable,
    }]));
}

/**
 * A template's set-up (W12, W14): what fills each blank, whether the person sending may change it, and
 * the numbers the template may be sent from. `numbers`: the numbers of the template's own account.
 */
/** `onChanged`: something was saved while the window stays open (a heading's file is saved as soon as it is chosen). */
export function TemplateDialog({ template, numbers, onClose, onSaved, onChanged }: { template: AdminTemplate; numbers: NumberRow[]; onClose: () => void; onSaved: (template: AdminTemplate) => void; onChanged?: () => void }) {
    const first = useMemo(() => settingsOf(template), [template]);
    // What is saved now: a file chosen in this window is saved at once and is no unsaved change.
    const [opened, setOpened] = useState(first);
    const [variables, setVariables] = useState(first);
    const fileSaved = (saved: AdminTemplate) => {
        const now = settingsOf(saved);
        const files = Object.fromEntries(template.fields.filter((field) => field.kind === "file" && now[field.key]).map((field) => [field.key, now[field.key]]));
        setOpened((current) => ({ ...current, ...Object.fromEntries(Object.entries(files).map(([key, item]) => [key, { ...item, editable: current[key]?.editable ?? item.editable }])) }));
        setVariables((current) => ({ ...current, ...Object.fromEntries(Object.entries(files).map(([key, item]) => [key, { ...item, editable: current[key]?.editable ?? item.editable }])) }));
        onChanged?.();
    };
    const [limit, setLimit] = useState<string[] | null>(template.numberIds);
    const [saving, setSaving] = useState(false);
    const { fields: merge } = useMergeFields();
    const labels = new Map(merge.map((item) => [item.source, item.label]));
    const dirty = differs(variables, opened) || differs(limit, template.numberIds);
    // A text left empty, a place or an offer's end half typed: said under the blanks, and not saved.
    const problem = blankSettingsProblem(template.fields, variables);
    const emptyText = problem !== null;
    const stuck = template.fields.filter((field) => (variables[field.key]?.source ?? "none") === "none" && variables[field.key]?.editable !== true);
    const sample = Object.fromEntries(Object.entries(variables).map(([key, item]) => [key, sampleValue(item, (source) => labels.get(source) ?? "Removed field")]));
    const save = async () => {
        setSaving(true);
        try {
            // Every blank is sent, so the template leaves the rule from before values could be locked.
            const all = Object.fromEntries(template.fields.map((field) => [field.key, variables[field.key] ?? { source: "none", editable: false }]));
            onSaved(await apiFetch<AdminTemplate>(`/communications/whatsapp/templates/${template.id}`, { method: "PATCH", body: JSON.stringify({ ...(template.fields.length ? { variables: all } : {}), numberIds: limit }) }));
            toast.success("Template saved");
        } catch (error) {
            toast.error((error as Error)?.message || "The template couldn't be saved");
        } finally {
            setSaving(false);
        }
    };
    const toggle = (id: string, on: boolean) => setLimit((current) => (on ? [...new Set([...(current ?? []), id])] : (current ?? []).filter((item) => item !== id)));
    return (
        <StandardDialog
            open onClose={saving ? () => undefined : onClose} maxWidth="md" title={`Set up ${templateTitle(template.name)}`}
            subtitle="Choose what fills each blank. A value is fixed for the person sending unless you let users change it."
            actions={<><Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button><Button disabled={saving || emptyText || (limit !== null && !limit.length)} isLoading={saving} onClick={() => void save()}>Save changes</Button></>}
        >
            <UnsavedGuard dirty={dirty} pending={saving} />
            <div className="grid min-w-0 gap-4 md:grid-cols-[minmax(0,1fr)_280px]">
                <div className="min-w-0 space-y-4">
                    {template.setup === "OLD_RULE" ? <p role="status" className="rounded-md bg-status-info px-3 py-2 text-sm text-status-info-foreground">This template was set up before values could be fixed, so people can change every value. Switch off what should stay fixed, then save.</p> : null}
                    {template.fields.length
                        ? <TemplateBlanks template={template} variables={variables} onChange={setVariables} lockable hidePreview templateId={template.id} onFileSaved={fileSaved} />
                        : <p className="text-sm text-muted-foreground">This template has no blanks: everyone gets the same words.</p>}
                    {problem ? <p role="alert" className="text-sm text-destructive">{problem}</p> : null}
                    {template.note ? <p className="text-xs text-muted-foreground">{template.note}</p> : null}
                    {stuck.length ? <p role="status" className="text-sm text-status-warning-foreground">{stuck.length === 1 ? "One blank has" : `${stuck.length} blanks have`} no default and can&apos;t be changed by users, so the template can&apos;t be sent until that is set.</p> : null}
                    {numbers.length > 1 || limit !== null ? (
                        <fieldset className="min-w-0 space-y-2 border-t pt-3">
                            <legend className="sr-only">Numbers</legend>
                            <p className="text-sm font-medium">Use on these numbers</p>
                            <RadioGroup value={limit === null ? "all" : "some"} aria-label="Use on these numbers" onValueChange={(value) => setLimit(value === "all" ? null : template.numberIds ?? numbers.map((number) => number.id))}>
                                <div className="flex items-center gap-2"><RadioGroupItem value="all" id="template-numbers-all" /><Label htmlFor="template-numbers-all">Every number of this account, also ones added later</Label></div>
                                <div className="flex items-center gap-2"><RadioGroupItem value="some" id="template-numbers-some" /><Label htmlFor="template-numbers-some">Only the numbers ticked below</Label></div>
                            </RadioGroup>
                            {limit !== null ? (
                                <ul className="ml-6 space-y-1">
                                    {numbers.map((number) => (
                                        <li key={number.id} className="flex items-center gap-2">
                                            <Checkbox id={`template-number-${number.id}`} checked={limit.includes(number.id)} onCheckedChange={(checked) => toggle(number.id, checked === true)} />
                                            <Label htmlFor={`template-number-${number.id}`} className="font-normal"><span className="tabular-nums">{number.displayPhone}</span>{number.verifiedName ? <span className="text-muted-foreground"> · {number.verifiedName}</span> : null}</Label>
                                        </li>
                                    ))}
                                </ul>
                            ) : null}
                            {limit !== null && !limit.length ? <p role="alert" className="text-xs text-destructive">Tick at least one number.</p> : <p className="text-xs text-muted-foreground">The chat, campaigns and automations offer this template only on these numbers.</p>}
                        </fieldset>
                    ) : null}
                </div>
                <aside aria-label="How it will look" className="min-w-0 md:sticky md:top-0 md:self-start">
                    <p className="mb-1.5 text-xs font-medium text-muted-foreground">On the phone</p>
                    <div className="rounded-xl border bg-muted/50 p-3"><TemplatePreview template={template} values={sample} address={(blank) => `/api/communications/whatsapp/templates/${template.id}/files?key=${encodeURIComponent(blank)}`} /></div>
                    <p className="mt-2 text-xs text-muted-foreground">A field in [brackets] is filled from the lead when the message is sent. Campaigns and automations always use these defaults.</p>
                </aside>
            </div>
        </StandardDialog>
    );
}
