"use client";

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { workspaceDateTimeInputToIso } from "@/lib/date-format";
import { pickDispositionGroup, suggestDispositionOutcome } from "@/lib/telephony-call-status";
import {
    dispositionFormFields,
    effectiveFieldModes,
    type DispositionFieldDef,
    type DispositionFieldMode,
    type OutcomeRules,
} from "@/lib/call-disposition-fields";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { DispositionContext } from "@/components/telephony/disposition-context";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type Outcome = OutcomeRules & {
    id: string;
    groupId: string;
    parentOutcomeId: string | null;
    name: string;
    isActive: boolean;
    order?: number;
};

type Group = { id: string; name: string; isActive: boolean; outcomes: Outcome[] };

const NOT_SET = "__not_set__";

// The Disposition form (owner decisions, 16 Dec 2026): pick the group, outcome and that outcome's own
// sub-outcomes; only the fields the outcome (or sub-outcome) shows appear, mandatory ones marked. Saving
// records the outcome as a "Call Disposition" activity and, when the workspace switch is on, updates the
// lead status / opportunity stage / mapped fields.
export function LogCallOutcomeDialog({
    open,
    onClose,
    leadId,
    opportunityId,
    callLogId,
    campaignMemberId,
    restrictToGroupId,
    callStatus,
    onLogged,
    onRefused,
}: {
    open: boolean;
    onClose: () => void;
    leadId?: string | null;
    opportunityId?: string | null;
    callLogId?: string | null;
    // When logging a campaign call, the campaign's own disposition set is used automatically
    // and the group selector is skipped -- the agent picks straight from that set's outcomes.
    campaignMemberId?: string | null;
    restrictToGroupId?: string | null;
    callStatus?: string | null;
    onLogged?: () => void;
    // A campaign call that is with someone else by now (the server answers 403): the caller stops offering it.
    onRefused?: (message: string) => void;
}) {
    const [groups, setGroups] = useState<Group[]>([]);
    const [addedFields, setAddedFields] = useState<DispositionFieldDef[]>([]);
    const [loading, setLoading] = useState(true);
    const [groupId, setGroupId] = useState(restrictToGroupId ?? "");
    const [outcomeId, setOutcomeId] = useState("");
    const [subOutcomeId, setSubOutcomeId] = useState("");
    const [values, setValues] = useState<Record<string, unknown>>({});
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!open) return;
        setLoading(true);
        Promise.all([
            apiFetch<Group[]>("/disposition-groups"),
            apiFetch<DispositionFieldDef[]>("/disposition-fields").catch(() => []),
        ])
            .then(([data, fields]) => {
                const active = (Array.isArray(data) ? data : []).filter((g) => g.isActive);
                setGroups(active);
                setAddedFields((Array.isArray(fields) ? fields : []).map((field) => ({ ...field, builtIn: false, options: Array.isArray(field.options) ? field.options : [] })));
                const group = pickDispositionGroup(active, restrictToGroupId);
                if (group) {
                    setGroupId(group);
                    const suggested = suggestDispositionOutcome((active.find((g) => g.id === group)?.outcomes ?? []).filter((o) => !o.parentOutcomeId), callStatus);
                    if (suggested) setOutcomeId(suggested);
                }
            })
            .catch(() => toast.error("Couldn't load the call outcomes"))
            .finally(() => setLoading(false));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    const activeGroup = groups.find((g) => g.id === groupId) ?? null;
    const byOrder = (a: Outcome, b: Outcome) => (a.order ?? 0) - (b.order ?? 0);
    const topLevelOutcomes = (activeGroup?.outcomes ?? []).filter((o) => !o.parentOutcomeId && o.isActive).sort(byOrder);
    const selectedOutcome = topLevelOutcomes.find((o) => o.id === outcomeId) ?? null;
    // Each outcome has its own sub-outcomes.
    const subOutcomes = (activeGroup?.outcomes ?? []).filter((o) => o.parentOutcomeId === outcomeId && o.isActive).sort(byOrder);
    const selectedSub = subOutcomes.find((o) => o.id === subOutcomeId) ?? null;
    const subRequired = !!selectedOutcome && subOutcomes.length > 0 && selectedOutcome.subOutcomeRequired !== false;

    const formFields = useMemo(() => dispositionFormFields(addedFields), [addedFields]);
    const modes: Record<string, DispositionFieldMode> = selectedOutcome ? effectiveFieldModes(selectedOutcome, selectedSub, formFields.map((field) => field.key)) : {};
    const visibleFields = formFields.filter((field) => (modes[field.key] ?? "HIDDEN") !== "HIDDEN");

    const reset = () => {
        setGroupId(restrictToGroupId ?? "");
        setOutcomeId("");
        setSubOutcomeId("");
        setValues({});
    };

    const handleClose = () => {
        reset();
        onClose();
    };

    const setValue = (key: string, value: unknown) => setValues((current) => ({ ...current, [key]: value }));

    const isBlank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

    // Asks before a filled-in form is thrown away (Cancel, Escape or a click outside); not after saving.
    const canDismiss = useEditorDismissGuard(open && Object.values(values).some((value) => !isBlank(value)), open && saving);
    const requestClose = () => { if (canDismiss(requestClose)) handleClose(); };

    const save = async () => {
        if (!selectedOutcome) {
            toast.error("Choose an outcome");
            return;
        }
        if (subRequired && !selectedSub) {
            toast.error("Choose a sub-outcome");
            return;
        }
        const missing = visibleFields.find((field) => modes[field.key] === "REQUIRED" && isBlank(values[field.key]));
        if (missing) {
            toast.error(`${missing.label} is required for this outcome`);
            return;
        }
        const shown = (key: string) => visibleFields.some((field) => field.key === key);
        const builtIn = (key: string) => (shown(key) && !isBlank(values[key]) ? values[key] : null);
        // Date-and-time answers are sent as an exact moment in the workspace's time zone, as every
        // screen shows them (not the zone of the agent's computer), like the callback time.
        const fieldValues = Object.fromEntries(visibleFields.filter((field) => !field.builtIn && !isBlank(values[field.key])).map((field) => [field.key, field.type === "DATETIME" ? workspaceDateTimeInputToIso(String(values[field.key])) : values[field.key]]));
        setSaving(true);
        try {
            const result = await apiFetch<{ mapping?: { lead: string; opportunity: string; notes: string[] } }>("/call-dispositions", {
                method: "POST",
                body: JSON.stringify({
                    leadId: leadId || null,
                    opportunityId: opportunityId || null,
                    callLogId: callLogId || null,
                    dispositionOutcomeId: (selectedSub ?? selectedOutcome).id,
                    interestLevel: builtIn("interestLevel"),
                    nextAction: builtIn("nextAction"),
                    callbackAt: builtIn("callbackAt") ? workspaceDateTimeInputToIso(String(values.callbackAt)) : null,
                    reasonLost: builtIn("reasonLost"),
                    notes: builtIn("notes"),
                    fieldValues,
                    campaignMemberId: campaignMemberId || null,
                }),
            });
            const updated = [result?.mapping?.lead === "updated" ? "lead" : null, result?.mapping?.opportunity === "updated" ? "opportunity" : null].filter(Boolean);
            toast.success(updated.length ? `Disposition saved; the ${updated.join(" and ")} ${updated.length > 1 ? "were" : "was"} updated` : "Disposition saved");
            for (const note of result?.mapping?.notes ?? []) toast.warning(note);
            onLogged?.();
            handleClose();
        } catch (error: any) {
            if (campaignMemberId && error?.status === 403 && onRefused) {
                onRefused(error?.message || "This campaign call is with someone else, so you can't log its outcome.");
                handleClose();
            } else {
                toast.error(error?.message || "The disposition couldn't be saved");
            }
        } finally {
            setSaving(false);
        }
    };

    return (
        <StandardDialog
            open={open}
            onClose={requestClose}
            title="Disposition"
            subtitle="Record the outcome of this call"
            maxWidth="sm"
            actions={
                <>
                    <Button variant="outline" onClick={requestClose} disabled={saving}>Cancel</Button>
                    <Button disabled={saving || loading || !selectedOutcome} onClick={save}>{saving ? "Saving…" : "Save disposition"}</Button>
                </>
            }
        >
            <div className="space-y-3 p-[18px] pt-1">
                {loading ? (
                    <p className="text-sm text-muted-foreground">Loading…</p>
                ) : groups.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No call outcomes are set up yet. Ask an admin to add them in Settings › Calling › Outcomes.</p>
                ) : (
                    <>
                        <DispositionContext open={open} leadId={leadId} opportunityId={opportunityId} />
                        {!restrictToGroupId && groups.length > 1 && (
                            <div className="space-y-1.5">
                                <Label htmlFor="disposition-group">Outcome group</Label>
                                <Select value={groupId} onValueChange={(value) => { setGroupId(value); setOutcomeId(""); setSubOutcomeId(""); }}>
                                    <SelectTrigger id="disposition-group" className="w-full"><SelectValue placeholder="Choose a group" /></SelectTrigger>
                                    <SelectContent>
                                        {groups.map((group) => <SelectItem key={group.id} value={group.id}>{group.name}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                        )}

                        {groupId && (
                            <div className="space-y-1.5">
                                <Label htmlFor="disposition-outcome">Outcome <span className="text-destructive">*</span></Label>
                                <Select value={outcomeId} onValueChange={(value) => { setOutcomeId(value); setSubOutcomeId(""); }}>
                                    <SelectTrigger id="disposition-outcome" className="w-full"><SelectValue placeholder="Choose an outcome" /></SelectTrigger>
                                    <SelectContent>
                                        {topLevelOutcomes.map((outcome) => <SelectItem key={outcome.id} value={outcome.id}>{outcome.name}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                        )}

                        {selectedOutcome && subOutcomes.length > 0 && (
                            <div className="space-y-1.5">
                                <Label htmlFor="disposition-sub-outcome">Sub-outcome {subRequired && <span className="text-destructive">*</span>}</Label>
                                <Select value={subOutcomeId} onValueChange={setSubOutcomeId}>
                                    <SelectTrigger id="disposition-sub-outcome" className="w-full"><SelectValue placeholder="Choose a sub-outcome" /></SelectTrigger>
                                    <SelectContent>
                                        {subOutcomes.map((outcome) => <SelectItem key={outcome.id} value={outcome.id}>{outcome.name}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                        )}

                        {selectedOutcome && visibleFields.map((field) => (
                            <DispositionFieldInput
                                key={field.key}
                                field={field}
                                required={modes[field.key] === "REQUIRED"}
                                value={values[field.key]}
                                onChange={(value) => setValue(field.key, value)}
                            />
                        ))}
                    </>
                )}
            </div>
        </StandardDialog>
    );
}

function DispositionFieldInput({ field, required, value, onChange }: { field: DispositionFieldDef; required: boolean; value: unknown; onChange: (value: unknown) => void }) {
    const id = `disposition-field-${field.key}`;
    const label = <Label htmlFor={id}>{field.label} {required && <span className="text-destructive">*</span>}</Label>;
    const text = value === undefined || value === null ? "" : String(value);
    switch (field.type) {
        case "LONG_TEXT":
            return <div className="space-y-1.5">{label}<Textarea id={id} rows={3} value={text} onChange={(event) => onChange(event.target.value)} /></div>;
        case "NUMBER":
            return <div className="space-y-1.5">{label}<Input id={id} type="number" inputMode="decimal" value={text} onChange={(event) => onChange(event.target.value)} /></div>;
        case "DATE":
            return <div className="space-y-1.5">{label}<Input id={id} type="date" value={text} onChange={(event) => onChange(event.target.value)} /></div>;
        case "DATETIME":
            return (
                <div className="space-y-1.5">
                    {label}
                    <Input id={id} type="datetime-local" value={text} onChange={(event) => onChange(event.target.value)} />
                    {field.key === "callbackAt" && <p className="text-xs text-muted-foreground">Setting this creates a callback task due at this time.</p>}
                </div>
            );
        case "DROPDOWN":
            return (
                <div className="space-y-1.5">
                    {label}
                    <Select value={text || NOT_SET} onValueChange={(next) => onChange(next === NOT_SET ? "" : next)}>
                        <SelectTrigger id={id} className="w-full"><SelectValue placeholder="Not set" /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value={NOT_SET}>Not set</SelectItem>
                            {field.options.map((option) => <SelectItem key={option} value={option}>{field.key === "interestLevel" ? option.charAt(0) + option.slice(1).toLowerCase() : option}</SelectItem>)}
                        </SelectContent>
                    </Select>
                </div>
            );
        case "MULTI_SELECT": {
            const chosen = Array.isArray(value) ? value.map(String) : [];
            return (
                <fieldset className="space-y-1.5">
                    <legend className="text-sm font-medium">{field.label} {required && <span className="text-destructive">*</span>}</legend>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        {field.options.map((option) => (
                            <label key={option} className="flex items-center gap-2 text-sm">
                                <Checkbox
                                    checked={chosen.includes(option)}
                                    onCheckedChange={(checked) => onChange(checked ? [...chosen, option] : chosen.filter((item) => item !== option))}
                                />
                                {option}
                            </label>
                        ))}
                    </div>
                </fieldset>
            );
        }
        case "BOOLEAN":
            return (
                <div className="space-y-1.5">
                    {label}
                    <Select value={value === true ? "yes" : value === false ? "no" : NOT_SET} onValueChange={(next) => onChange(next === "yes" ? true : next === "no" ? false : null)}>
                        <SelectTrigger id={id} className="w-full"><SelectValue placeholder="Not set" /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value={NOT_SET}>Not set</SelectItem>
                            <SelectItem value="yes">Yes</SelectItem>
                            <SelectItem value="no">No</SelectItem>
                        </SelectContent>
                    </Select>
                </div>
            );
        default:
            return <div className="space-y-1.5">{label}<Input id={id} value={text} onChange={(event) => onChange(event.target.value)} placeholder={field.key === "nextAction" ? "e.g. Send proposal" : undefined} /></div>;
    }
}
