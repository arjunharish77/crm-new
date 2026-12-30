"use client";

import { ChoiceList } from "@/components/targets/choice-list";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { triggerGroups } from "@/components/automations/trigger-types";
import { ABANDONED_DEFAULT, ABANDONED_MOST, APPLICATION_CHANGE_FIELDS, portalSettingKeys, portalTrigger } from "@/lib/automation-portal-triggers";
import type { AutomationBuilder } from "./use-automation-builder";

// The trigger's own settings in the side panel: what "Application changed" looks at, and what a portal trigger is kept to.

const ANY = "__any__";

/** The triggers to choose from, under their headings. */
export function TriggerChoices({ triggers }: { triggers: ReturnType<AutomationBuilder["getAvailableTriggerTypes"]> }) {
    return triggerGroups(triggers).map((group) => (
        <SelectGroup key={group.title}>
            <SelectLabel>{group.title}</SelectLabel>
            {group.triggers.map((trigger) => <SelectItem key={trigger.value} value={trigger.value}>{trigger.label}</SelectItem>)}
        </SelectGroup>
    ));
}

/** One filter: "any", or one of the list. A choice that is no longer in the list stays visible. */
function Filter({ label, any, options, value, onChange }: { label: string; any: string; options: Array<{ id: string; name: string }>; value: string | undefined; onChange: (value: string | undefined) => void }) {
    if (!options.length && !value) return null;
    return (
        <div className="space-y-1.5">
            <Label>{label}</Label>
            <Select value={value || ANY} onValueChange={(next) => onChange(next === ANY ? undefined : next)}>
                <SelectTrigger aria-label={label} className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                    <SelectItem value={ANY}>{any}</SelectItem>
                    {options.map((option) => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}
                    {value && !options.some((option) => option.id === value) ? <SelectItem value={value}>No longer there</SelectItem> : null}
                </SelectContent>
            </Select>
        </div>
    );
}

function ApplicationChanged({ s }: { s: AutomationBuilder }) {
    const { triggerSettings, setTriggerSettings, applicationFieldGroups } = s;
    const chosen: string[] = Array.isArray(triggerSettings.changedFields) ? triggerSettings.changedFields : [];
    const only = Array.isArray(triggerSettings.changedFields);
    const options = [
        ...APPLICATION_CHANGE_FIELDS.map((field) => ({ id: field.key as string, label: field.label as string })),
        ...applicationFieldGroups.flatMap((group) => group.fields.map((field) => ({ id: `customFields.${field.key}`, label: group.programme ? `${group.programme}: ${field.label}` : field.label }))),
    ];
    return (
        <>
            <div className="space-y-1.5">
                <Label>Starts on</Label>
                <Select value={only ? "SOME" : "ANY"} onValueChange={(value) => setTriggerSettings({ ...triggerSettings, changedFields: value === "SOME" ? chosen : undefined })}>
                    <SelectTrigger aria-label="Starts on" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="ANY">Any change</SelectItem>
                        <SelectItem value="SOME">Only when one of these changes</SelectItem>
                    </SelectContent>
                </Select>
            </div>
            {only ? (
                <div className="space-y-1.5">
                    <ChoiceList label="Fields" placeholder="Choose fields" options={options} value={chosen} invalid={!chosen.length} onChange={(changedFields) => setTriggerSettings({ ...triggerSettings, changedFields })} />
                    {!chosen.length ? <p className="text-xs text-destructive">Choose at least one field. Until then it starts on any change.</p> : null}
                </div>
            ) : null}
        </>
    );
}

function PortalEvent({ s }: { s: AutomationBuilder }) {
    const { triggerType, triggerSettings, setTriggerSettings, portalChoices, programmes } = s;
    const keys = new Set<string>(portalSettingKeys(triggerType)), change = (patch: Record<string, unknown>) => setTriggerSettings({ ...triggerSettings, ...patch });
    const portals = portalChoices.portals.filter((portal) => !triggerSettings.portalId || portal.id === triggerSettings.portalId);
    const forms = portals.flatMap((portal) => portal.forms.map((form) => ({ id: form.id, name: portals.length > 1 ? `${form.name} (${portal.name})` : form.name })));
    const fees = portalChoices.fees.filter((fee) => !triggerSettings.portalId || !fee.portalId || fee.portalId === triggerSettings.portalId);
    const unit = triggerSettings.afterUnit === "hours" ? "hours" : "days";
    return (
        <>
            {keys.has("after") ? (
                <div className="space-y-1.5">
                    <Label htmlFor="trigger-left-after">Nobody touched it for</Label>
                    <div className="grid grid-cols-2 gap-2">
                        <Input id="trigger-left-after" type="number" inputMode="numeric" min={1} max={ABANDONED_MOST[unit]} value={triggerSettings.after ?? ABANDONED_DEFAULT.after} onChange={(event) => change({ after: event.target.value === "" ? "" : Math.min(ABANDONED_MOST[unit], Math.max(1, Math.round(Number(event.target.value) || 1))) })} />
                        <Select value={unit} onValueChange={(value) => change({ afterUnit: value, after: Math.min(ABANDONED_MOST[value as "hours" | "days"], Number(triggerSettings.after) || ABANDONED_DEFAULT.after) })}>
                            <SelectTrigger aria-label="Hours or days" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent><SelectItem value="hours">Hours</SelectItem><SelectItem value="days">Days</SelectItem></SelectContent>
                        </Select>
                    </div>
                    <p className="text-xs text-muted-foreground">Starts once for each form that was begun and not sent in.</p>
                </div>
            ) : null}
            {keys.has("sentIn") ? (
                <div className="space-y-1.5">
                    <Label>Which time</Label>
                    <Select value={triggerSettings.sentIn || ANY} onValueChange={(value) => change({ sentIn: value === ANY ? undefined : value })}>
                        <SelectTrigger aria-label="Which time" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent><SelectItem value={ANY}>Every time it is sent in</SelectItem><SelectItem value="FIRST">Only the first time</SelectItem><SelectItem value="AGAIN">Only again, after changes</SelectItem></SelectContent>
                    </Select>
                </div>
            ) : null}
            <Filter label="Portal" any="Any portal" options={portalChoices.portals} value={triggerSettings.portalId} onChange={(portalId) => change({ portalId, formId: undefined, feeId: undefined })} />
            {keys.has("feeId") ? <Filter label="Fee" any="Any fee" options={fees} value={triggerSettings.feeId} onChange={(feeId) => change({ feeId })} /> : null}
            <Filter label="Form" any="Any form" options={forms} value={triggerSettings.formId} onChange={(formId) => change({ formId })} />
            <Filter label="Program" any="Any program" options={programmes} value={triggerSettings.programId} onChange={(programId) => change({ programId })} />
            {keys.has("includePart") ? (
                <div className="flex items-center justify-between gap-3">
                    <Label htmlFor="trigger-include-part">Also when only a part is paid</Label>
                    <Switch id="trigger-include-part" checked={triggerSettings.includePart === true} onCheckedChange={(checked) => change({ includePart: checked === true ? true : undefined })} />
                </div>
            ) : null}
            <p className="text-xs leading-5 text-muted-foreground">
                Runs for the person&apos;s lead, within about a minute. {portalTrigger(triggerType)?.about === "document" ? "A document counts once the virus check has passed it. " : ""}Test submissions never start it.
            </p>
        </>
    );
}

export function TriggerSettings({ s }: { s: AutomationBuilder }) {
    if (s.triggerType === "APPLICATION_UPDATED") return <ApplicationChanged s={s} />;
    return portalTrigger(s.triggerType) ? <PortalEvent s={s} /> : null;
}
