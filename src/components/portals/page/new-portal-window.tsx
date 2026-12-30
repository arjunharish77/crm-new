"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Segmented } from "@/components/ui/segmented";
import { SelectItem } from "@/components/ui/select";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { PORTAL_PACKS, packOf } from "@/lib/portals/packs";
import { STARTER_LOOKS } from "@/lib/portals/starters";
import { LookPreview } from "../look-preview";
import { fieldErrors, portalApi, saidBy, type PortalRow, type PortalTemplate } from "../portal-api";

type Start = "look" | "template" | "copy";
const CARD = "flex cursor-pointer gap-2.5 rounded-lg border bg-card p-3 text-left hover:bg-muted has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-data-[state=checked]:border-primary has-data-[state=checked]:bg-selected";

/** Draw it only while it is open. */
export function NewPortalWindow({ portals, copyOf, onClose }: { portals: PortalRow[]; copyOf?: PortalRow; onClose: () => void }) {
    return <StandardDialog open maxWidth="sm" onClose={onClose} title={copyOf ? "Copy this portal" : "New portal"} subtitle={copyOf ? `The copy has the pages, forms, files and settings of ${copyOf.name}. Addresses, testers and what people sent in stay with it.` : "It starts with pages and a form that work. You change them in the builder; nobody sees anything until you publish."}><NewPortalForm portals={portals} copyOf={copyOf} onClose={onClose} /></StandardDialog>;
}
function NewPortalForm({ portals, copyOf, onClose }: { portals: PortalRow[]; copyOf?: PortalRow; onClose: () => void }) {
    const router = useRouter(), firstName = copyOf ? `Copy of ${copyOf.name}`.slice(0, 120) : "";
    const [name, setName] = useState(firstName), [packKey, setPackKey] = useState(PORTAL_PACKS[0].key), [start, setStart] = useState<Start>("look"), [look, setLook] = useState(STARTER_LOOKS[0].key), [templateId, setTemplateId] = useState<string>(), [fromId, setFromId] = useState<string>();
    const [templates, setTemplates] = useState<PortalTemplate[] | null>(null), [error, setError] = useState<string | null>(null), [fields, setFields] = useState<Record<string, string>>({}), [busy, setBusy] = useState(false);
    useEditorDismissGuard(name !== firstName, busy);
    useEffect(() => { if (!copyOf) portalApi.templates().then((loaded) => setTemplates(loaded.templates.filter((template) => template.kind === "PORTAL"))).catch(() => setTemplates([])); }, [copyOf]);
    const usable = (templates ?? []).filter((template) => !template.packKey || template.packKey === packKey);
    const create = async (event: React.FormEvent) => {
        event.preventDefault();
        const wrong: Record<string, string> = {};
        if (!name.trim()) wrong.name = "Give the portal a name";
        if (!copyOf && start === "template" && !templateId) wrong.templateId = "Choose a template";
        if (!copyOf && start === "copy" && !fromId) wrong.copyOf = "Choose a portal";
        setFields(wrong); setError(null);
        if (Object.keys(wrong).length) return;
        const from = copyOf ?? (start === "copy" ? portals.find((portal) => portal.id === fromId) : undefined);
        setBusy(true);
        try {
            const { id } = await portalApi.create({ name: name.trim(), packKey: from?.packKey ?? packKey, ...(from ? { copyOf: from.id } : start === "template" ? { templateId } : { look }) });
            router.push(`/dashboard/portals/${id}`);
        } catch (problem) { setFields(fieldErrors(problem)); setError(saidBy(problem)); setBusy(false); }
    };
    return (
        <form onSubmit={create} noValidate className="space-y-4">
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
            <FormField id="portal-name" label="Name" required error={fields.name} help="Visitors see it too. You can change it later."><Input value={name} onChange={(event) => setName(event.target.value)} maxLength={120} autoFocus /></FormField>
            {copyOf ? null : <>
                <fieldset className="space-y-1.5"><legend className="text-sm font-medium">What it is for</legend>
                    <RadioGroup value={packKey} onValueChange={(key) => { setPackKey(key); setTemplateId(undefined); }} className="grid gap-2 sm:grid-cols-2">{PORTAL_PACKS.map((pack) => <label key={pack.key} className={CARD}><RadioGroupItem value={pack.key} className="mt-0.5" /><span className="min-w-0"><span className="block text-sm font-medium">{pack.label}</span><span className="block text-xs text-muted-foreground">{pack.description}</span></span></label>)}</RadioGroup>
                </fieldset>
                <div className="space-y-2"><p className="text-sm font-medium">Start with</p>
                    <Segmented label="Start with" value={start} onChange={setStart} options={[{ value: "look", label: "A look" }, { value: "template", label: "A saved template" }, { value: "copy", label: "Another portal" }]} />
                    {start === "look" ? <RadioGroup aria-label="Look" value={look} onValueChange={setLook} className="grid grid-cols-2 gap-2 sm:grid-cols-3">{STARTER_LOOKS.map((entry) => <label key={entry.key} className={`${CARD} flex-col gap-1.5 p-2`} title={entry.description}><LookPreview theme={entry.theme} className="w-full rounded border" /><span className="flex items-center gap-1.5 text-sm"><RadioGroupItem value={entry.key} /><span className="min-w-0 truncate">{entry.label}</span></span></label>)}</RadioGroup> : null}
                    {start === "template" ? templates && !usable.length ? <p className="text-sm text-muted-foreground">There is no saved template for {packOf(packKey).label.toLowerCase()} yet. Save a portal as a template from its page.</p> : <SelectField id="portal-template" label="Template" value={templateId ?? ""} onValueChange={setTemplateId} error={fields.templateId} placeholder={templates ? "Choose a template" : "Loading…"} disabled={!templates}>{usable.map((template) => <SelectItem key={template.id} value={template.id}>{template.name}</SelectItem>)}</SelectField> : null}
                    {start === "copy" ? portals.length ? <SelectField id="portal-from" label="Portal" value={fromId ?? ""} onValueChange={setFromId} error={fields.copyOf} placeholder="Choose a portal" help="The copy keeps what that portal is for.">{portals.map((portal) => <SelectItem key={portal.id} value={portal.id}>{portal.name}</SelectItem>)}</SelectField> : <p className="text-sm text-muted-foreground">There is no other portal to copy yet.</p> : null}
                </div>
            </>}
            <div className="flex justify-end gap-2 pt-1"><Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" isLoading={busy}>{copyOf ? "Make a copy" : "Create portal"}</Button></div>
        </form>
    );
}
