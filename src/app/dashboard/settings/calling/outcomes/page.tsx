"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { ChevronDown, ChevronRight, ChevronUp, ListPlus, Pencil, PhoneCall, Plus, Trash2 } from "lucide-react";
import { ModuleGate } from "@/components/common/module-gate";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useConfirm } from "@/components/common/dialogs-provider";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
    DISPOSITION_FIELD_TYPES,
    DISPOSITION_TARGET_FIELDS,
    dispositionFormFields,
    effectiveFieldModes,
    type DispositionFieldDef,
    type DispositionFieldMode,
    type DispositionFieldType,
    type OutcomeRules,
} from "@/lib/call-disposition-fields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DispositionContextSettings } from "@/components/admin/disposition-context-settings";

// Settings › Calling › Outcomes (owner decisions, 16 Dec 2026): groups of outcomes, each outcome with
// its own sub-outcomes; per outcome and sub-outcome which fields the Disposition form shows and which
// are mandatory, and what it updates (lead status, opportunity stage per type). Fields tab: fields
// added to the form, optionally written into a lead or opportunity field. One switch turns the updates
// on or off for the workspace.

type Outcome = OutcomeRules & { id: string; groupId: string; parentOutcomeId: string | null; name: string; order: number; isActive: boolean };
type Group = { id: string; name: string; order: number; isActive: boolean; outcomes: Outcome[] };
type AddedField = DispositionFieldDef & { id: string; isActive: boolean; order: number };
type LeadStatus = { key: string; label: string; isActive?: boolean };
type OpportunityType = { id: string; name: string; isActive?: boolean; stages?: Array<{ id: string; name: string }> };
type CustomField = { key: string; label: string; objectType: string };

const MODE_LABEL: Record<DispositionFieldMode, string> = { HIDDEN: "Hidden", SHOWN: "Shown", REQUIRED: "Mandatory" };
const NO_CHANGE = "__no_change__";
const SAME_AS_OUTCOME = "__same__";
const NONE = "__none__";

function sortByOrder<T extends { order: number }>(items: T[]) {
    return [...items].sort((a, b) => a.order - b.order);
}

function CallOutcomesSettings() {
    const confirm = useConfirm();
    const [groups, setGroups] = useState<Group[]>([]);
    const [fields, setFields] = useState<AddedField[]>([]);
    const [statuses, setStatuses] = useState<LeadStatus[]>([]);
    const [types, setTypes] = useState<OpportunityType[]>([]);
    const [customFields, setCustomFields] = useState<CustomField[]>([]);
    const [mappingEnabled, setMappingEnabled] = useState(false);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [expanded, setExpanded] = useState<Record<string, boolean>>({});
    const [groupDialog, setGroupDialog] = useState<{ open: boolean; group: Group | null }>({ open: false, group: null });
    const [outcomeDialog, setOutcomeDialog] = useState<{ groupId: string; outcome: Outcome | null; parent: Outcome | null } | null>(null);
    const [fieldDialog, setFieldDialog] = useState<{ field: AddedField | null } | null>(null);

    const load = useCallback(() => {
        setLoading(true);
        setLoadError(null);
        Promise.all([
            apiFetch<Group[]>("/disposition-groups"),
            apiFetch<AddedField[]>("/disposition-fields"),
            apiFetch<{ mappingEnabled: boolean }>("/disposition-settings"),
            apiFetch<LeadStatus[]>("/lead-statuses").catch(() => []),
            apiFetch<OpportunityType[]>("/opportunity-types").catch(() => []),
            apiFetch<CustomField[]>("/custom-fields").catch(() => []),
        ])
            .then(([groupRows, fieldRows, settings, statusRows, typeRows, customRows]) => {
                setGroups(Array.isArray(groupRows) ? groupRows : []);
                setFields((Array.isArray(fieldRows) ? fieldRows : []).map((field) => ({ ...field, builtIn: false, options: Array.isArray(field.options) ? field.options : [] })));
                setMappingEnabled(!!settings?.mappingEnabled);
                setStatuses((Array.isArray(statusRows) ? statusRows : []).filter((status) => status.isActive !== false));
                setTypes((Array.isArray(typeRows) ? typeRows : []).filter((type) => type.isActive !== false));
                setCustomFields(Array.isArray(customRows) ? customRows : []);
            })
            .catch(() => setLoadError("The call outcome settings couldn't be loaded."))
            .finally(() => setLoading(false));
    }, []);

    useEffect(load, [load]);

    const saveMapping = async (next: boolean) => {
        setMappingEnabled(next);
        try {
            await apiFetch("/disposition-settings", { method: "PUT", body: JSON.stringify({ mappingEnabled: next }) });
            toast.success(next ? "Outcomes now update leads and opportunities" : "Outcomes no longer update leads and opportunities");
        } catch (error: any) {
            setMappingEnabled(!next);
            toast.error(error?.message || "The setting couldn't be saved");
        }
    };

    const deleteGroup = async (group: Group) => {
        if (!(await confirm({ title: `Delete ${group.name}?`, description: "Its outcomes and sub-outcomes are deleted too. Outcomes already logged keep their history.", confirmLabel: "Delete group", destructive: true }))) return;
        try {
            await apiFetch(`/disposition-groups/${group.id}`, { method: "DELETE" });
            setGroups((current) => current.filter((g) => g.id !== group.id));
            toast.success("Group deleted");
        } catch (error: any) {
            toast.error(error?.message || "The group couldn't be deleted");
        }
    };

    const deleteOutcome = async (outcome: Outcome) => {
        const isSub = !!outcome.parentOutcomeId;
        if (!(await confirm({ title: `Delete ${outcome.name}?`, description: isSub ? "Outcomes already logged with it keep their history." : "Its sub-outcomes are deleted too. Outcomes already logged keep their history.", confirmLabel: isSub ? "Delete sub-outcome" : "Delete outcome", destructive: true }))) return;
        try {
            await apiFetch(`/disposition-outcomes/${outcome.id}`, { method: "DELETE" });
            setGroups((current) => current.map((g) => (g.id === outcome.groupId ? { ...g, outcomes: g.outcomes.filter((o) => o.id !== outcome.id && o.parentOutcomeId !== outcome.id) } : g)));
            toast.success(isSub ? "Sub-outcome deleted" : "Outcome deleted");
        } catch (error: any) {
            toast.error(error?.message || "It couldn't be deleted");
        }
    };

    const moveGroup = async (group: Group, direction: -1 | 1) => {
        const sorted = sortByOrder(groups);
        const index = sorted.findIndex((g) => g.id === group.id);
        if (!sorted[index + direction]) return;
        [sorted[index], sorted[index + direction]] = [sorted[index + direction], sorted[index]];
        setGroups(sorted.map((g, i) => ({ ...g, order: i + 1 })));
        try {
            await apiFetch("/disposition-groups/reorder", { method: "PUT", body: JSON.stringify({ ids: sorted.map((g) => g.id) }) });
        } catch {
            toast.error("The groups couldn't be reordered");
            load();
        }
    };

    const moveOutcome = async (outcome: Outcome, direction: -1 | 1) => {
        const group = groups.find((g) => g.id === outcome.groupId);
        if (!group) return;
        const siblings = sortByOrder(group.outcomes.filter((o) => o.parentOutcomeId === outcome.parentOutcomeId));
        const index = siblings.findIndex((o) => o.id === outcome.id);
        if (!siblings[index + direction]) return;
        [siblings[index], siblings[index + direction]] = [siblings[index + direction], siblings[index]];
        const reordered = siblings.map((o, i) => ({ ...o, order: i + 1 }));
        setGroups((current) => current.map((g) => (g.id === group.id ? { ...g, outcomes: [...g.outcomes.filter((o) => o.parentOutcomeId !== outcome.parentOutcomeId), ...reordered] } : g)));
        try {
            await apiFetch(`/disposition-groups/${group.id}/outcomes/reorder`, { method: "PUT", body: JSON.stringify({ ids: reordered.map((o) => o.id) }) });
        } catch {
            toast.error("The outcomes couldn't be reordered");
            load();
        }
    };

    const deleteField = async (field: AddedField) => {
        if (!(await confirm({ title: `Delete ${field.label}?`, description: "It disappears from the Disposition form. Answers already saved stay in each outcome's history.", confirmLabel: "Delete field", destructive: true }))) return;
        try {
            await apiFetch(`/disposition-fields/${field.id}`, { method: "DELETE" });
            setFields((current) => current.filter((f) => f.id !== field.id));
            toast.success("Field deleted");
        } catch (error: any) {
            toast.error(error?.message || "The field couldn't be deleted");
        }
    };

    const moveField = async (field: AddedField, direction: -1 | 1) => {
        const sorted = sortByOrder(fields);
        const index = sorted.findIndex((f) => f.id === field.id);
        if (!sorted[index + direction]) return;
        [sorted[index], sorted[index + direction]] = [sorted[index + direction], sorted[index]];
        setFields(sorted.map((f, i) => ({ ...f, order: i + 1 })));
        try {
            await apiFetch("/disposition-fields/reorder", { method: "PUT", body: JSON.stringify({ ids: sorted.map((f) => f.id) }) });
        } catch {
            toast.error("The fields couldn't be reordered");
            load();
        }
    };

    const saveOutcome = (saved: Outcome) => {
        setGroups((current) => current.map((g) => {
            if (g.id !== saved.groupId) return g;
            const exists = g.outcomes.some((o) => o.id === saved.id);
            return { ...g, outcomes: exists ? g.outcomes.map((o) => (o.id === saved.id ? saved : o)) : [...g.outcomes, saved] };
        }));
        setExpanded((current) => ({ ...current, [saved.groupId]: true, ...(saved.parentOutcomeId ? { [saved.parentOutcomeId]: true } : {}) }));
        setOutcomeDialog(null);
    };

    const targetLabel = (field: AddedField) => {
        if (!field.targetEntity || !field.targetField) return null;
        const base = DISPOSITION_TARGET_FIELDS[field.targetEntity].find((item) => item.key === field.targetField)?.label;
        const custom = field.targetField.startsWith("customFields.") ? customFields.find((item) => item.objectType === field.targetEntity && item.key === field.targetField!.slice("customFields.".length))?.label : null;
        return `${field.targetEntity === "LEAD" ? "Lead" : "Opportunity"} › ${base ?? custom ?? field.targetField}`;
    };

    return (
        <div className="min-w-0 space-y-4">
            <PageHeader
                title="Call outcomes"
                description="The outcomes agents pick with Disposition, the fields each one asks for, and what it updates."
                actions={<Button onClick={() => setGroupDialog({ open: true, group: null })}><Plus className="size-4" />Add group</Button>}
            />

            {loading ? (
                <p className="text-sm text-muted-foreground">Loading…</p>
            ) : loadError ? (
                <ErrorState description={loadError} onRetry={load} />
            ) : (
                <>
                    <Card className="flex flex-wrap items-start justify-between gap-3 p-4">
                        <div className="min-w-0 max-w-2xl space-y-1">
                            <Label htmlFor="disposition-mapping" className="text-base">Update leads and opportunities from outcomes</Label>
                            <p className="text-sm text-muted-foreground">
                                When on, saving a disposition sets the lead status and opportunity stage chosen for that outcome, and writes fields linked to a lead or opportunity field. Fields the agent may not edit are left alone. When off, outcomes are only recorded.
                            </p>
                        </div>
                        <Switch id="disposition-mapping" checked={mappingEnabled} onCheckedChange={saveMapping} />
                    </Card>

                    <Tabs defaultValue="outcomes">
                        <TabsList>
                            <TabsTrigger value="outcomes">Outcomes</TabsTrigger>
                            <TabsTrigger value="fields">Fields ({fields.length})</TabsTrigger>
                            <TabsTrigger value="context">Shown above the outcome</TabsTrigger>
                        </TabsList>

                        <TabsContent value="context" className="mt-3">
                            <DispositionContextSettings />
                        </TabsContent>

                        <TabsContent value="outcomes" className="mt-3 space-y-3">
                            {groups.length === 0 ? (
                                <Card className="p-6 text-center text-sm text-muted-foreground">No outcome groups yet. Add one so agents can record what happened on their calls.</Card>
                            ) : sortByOrder(groups).map((group, groupIndex, sortedGroups) => {
                                const topLevel = sortByOrder(group.outcomes.filter((o) => !o.parentOutcomeId));
                                return (
                                    <Card key={group.id} className="overflow-hidden py-0">
                                        <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
                                            <button type="button" className="flex min-w-0 items-center gap-2 text-left" onClick={() => setExpanded((current) => ({ ...current, [group.id]: !current[group.id] }))} aria-expanded={!!expanded[group.id]}>
                                                <ChevronRight className={cn("size-4 shrink-0 transition-transform", expanded[group.id] && "rotate-90")} aria-hidden />
                                                <PhoneCall className="size-4 shrink-0 text-primary" aria-hidden />
                                                <span className="truncate font-bold">{group.name}</span>
                                                {!group.isActive && <Badge variant="outline">Inactive</Badge>}
                                                <span className="text-xs text-muted-foreground">{topLevel.length} outcome{topLevel.length === 1 ? "" : "s"}</span>
                                            </button>
                                            <div className="flex shrink-0 items-center gap-1">
                                                <Button variant="ghost" size="icon" aria-label={`Move ${group.name} up`} disabled={groupIndex === 0} onClick={() => moveGroup(group, -1)}><ChevronUp className="size-4" /></Button>
                                                <Button variant="ghost" size="icon" aria-label={`Move ${group.name} down`} disabled={groupIndex === sortedGroups.length - 1} onClick={() => moveGroup(group, 1)}><ChevronDown className="size-4" /></Button>
                                                <Button variant="outline" size="sm" onClick={() => setOutcomeDialog({ groupId: group.id, outcome: null, parent: null })}><Plus className="size-4" />Outcome</Button>
                                                <Button variant="ghost" size="icon" aria-label={`Edit ${group.name}`} onClick={() => setGroupDialog({ open: true, group })}><Pencil className="size-4" /></Button>
                                                <Button variant="ghost" size="icon" aria-label={`Delete ${group.name}`} onClick={() => deleteGroup(group)}><Trash2 className="size-4" /></Button>
                                            </div>
                                        </div>
                                        {expanded[group.id] && (
                                            <div className="divide-y">
                                                {topLevel.length === 0 ? (
                                                    <p className="p-3 text-sm text-muted-foreground">No outcomes in this group yet.</p>
                                                ) : topLevel.map((outcome, outcomeIndex) => {
                                                    const subs = sortByOrder(group.outcomes.filter((o) => o.parentOutcomeId === outcome.id));
                                                    return (
                                                        <div key={outcome.id}>
                                                            <OutcomeRow
                                                                outcome={outcome}
                                                                statuses={statuses}
                                                                detail={subs.length ? `${subs.length} sub-outcome${subs.length === 1 ? "" : "s"}` : null}
                                                                expanded={!!expanded[outcome.id]}
                                                                onToggle={subs.length ? () => setExpanded((current) => ({ ...current, [outcome.id]: !current[outcome.id] })) : undefined}
                                                                first={outcomeIndex === 0}
                                                                last={outcomeIndex === topLevel.length - 1}
                                                                onMove={(direction) => moveOutcome(outcome, direction)}
                                                                onAddSub={() => setOutcomeDialog({ groupId: group.id, outcome: null, parent: outcome })}
                                                                onEdit={() => setOutcomeDialog({ groupId: group.id, outcome, parent: null })}
                                                                onDelete={() => deleteOutcome(outcome)}
                                                                indent="pl-9"
                                                            />
                                                            {expanded[outcome.id] && subs.map((sub, subIndex) => (
                                                                <OutcomeRow
                                                                    key={sub.id}
                                                                    outcome={sub}
                                                                    statuses={statuses}
                                                                    first={subIndex === 0}
                                                                    last={subIndex === subs.length - 1}
                                                                    onMove={(direction) => moveOutcome(sub, direction)}
                                                                    onEdit={() => setOutcomeDialog({ groupId: group.id, outcome: sub, parent: outcome })}
                                                                    onDelete={() => deleteOutcome(sub)}
                                                                    indent="pl-16 bg-muted/30"
                                                                />
                                                            ))}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        )}
                                    </Card>
                                );
                            })}
                        </TabsContent>

                        <TabsContent value="fields" className="mt-3 space-y-3">
                            <Card className="overflow-hidden py-0">
                                <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
                                    <div className="min-w-0">
                                        <h2 className="font-bold">Fields on the Disposition form</h2>
                                        <p className="text-xs text-muted-foreground">Interest level, Next action, Callback, Reason lost and Notes are built in. Add your own here, then choose per outcome which ones show and which are mandatory.</p>
                                    </div>
                                    <Button size="sm" onClick={() => setFieldDialog({ field: null })}><Plus className="size-4" />Add field</Button>
                                </div>
                                {fields.length === 0 ? (
                                    <p className="p-3 text-sm text-muted-foreground">No fields added yet.</p>
                                ) : (
                                    <div className="divide-y">
                                        {sortByOrder(fields).map((field, index, sorted) => (
                                            <div key={field.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                                                <div className="min-w-0 space-y-0.5">
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        <span className="font-medium">{field.label}</span>
                                                        <Badge variant="outline">{DISPOSITION_FIELD_TYPES.find((type) => type.value === field.type)?.label ?? field.type}</Badge>
                                                        {!field.isActive && <Badge variant="outline">Inactive</Badge>}
                                                    </div>
                                                    <p className="text-xs text-muted-foreground">
                                                        {field.options.length ? `Options: ${field.options.join(", ")}` : null}
                                                        {field.options.length && targetLabel(field) ? " · " : null}
                                                        {targetLabel(field) ? `Writes into ${targetLabel(field)}` : null}
                                                    </p>
                                                </div>
                                                <div className="flex shrink-0 items-center gap-1">
                                                    <Button variant="ghost" size="icon" aria-label={`Move ${field.label} up`} disabled={index === 0} onClick={() => moveField(field, -1)}><ChevronUp className="size-4" /></Button>
                                                    <Button variant="ghost" size="icon" aria-label={`Move ${field.label} down`} disabled={index === sorted.length - 1} onClick={() => moveField(field, 1)}><ChevronDown className="size-4" /></Button>
                                                    <Button variant="ghost" size="icon" aria-label={`Edit ${field.label}`} onClick={() => setFieldDialog({ field })}><Pencil className="size-4" /></Button>
                                                    <Button variant="ghost" size="icon" aria-label={`Delete ${field.label}`} onClick={() => deleteField(field)}><Trash2 className="size-4" /></Button>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </Card>
                        </TabsContent>
                    </Tabs>
                </>
            )}

            {groupDialog.open && (
                <GroupDialog
                    group={groupDialog.group}
                    onClose={() => setGroupDialog({ open: false, group: null })}
                    onSaved={(saved) => {
                        setGroups((current) => (current.some((g) => g.id === saved.id) ? current.map((g) => (g.id === saved.id ? { ...g, ...saved } : g)) : [...current, { ...saved, outcomes: [] }]));
                        setGroupDialog({ open: false, group: null });
                    }}
                />
            )}

            {outcomeDialog && (
                <OutcomeDialog
                    groupId={outcomeDialog.groupId}
                    outcome={outcomeDialog.outcome}
                    parent={outcomeDialog.parent}
                    fields={fields}
                    statuses={statuses}
                    types={types}
                    mappingEnabled={mappingEnabled}
                    onClose={() => setOutcomeDialog(null)}
                    onSaved={saveOutcome}
                />
            )}

            {fieldDialog && (
                <FieldDialog
                    field={fieldDialog.field}
                    customFields={customFields}
                    onClose={() => setFieldDialog(null)}
                    onSaved={(saved) => {
                        const normalized = { ...saved, builtIn: false, options: Array.isArray(saved.options) ? saved.options : [] };
                        setFields((current) => (current.some((f) => f.id === saved.id) ? current.map((f) => (f.id === saved.id ? normalized : f)) : [...current, normalized]));
                        setFieldDialog(null);
                    }}
                />
            )}
        </div>
    );
}

function OutcomeRow({ outcome, statuses, detail, expanded, onToggle, first, last, onMove, onAddSub, onEdit, onDelete, indent }: {
    outcome: Outcome;
    statuses: LeadStatus[];
    detail?: string | null;
    expanded?: boolean;
    onToggle?: () => void;
    first: boolean;
    last: boolean;
    onMove: (direction: -1 | 1) => void;
    onAddSub?: () => void;
    onEdit: () => void;
    onDelete: () => void;
    indent: string;
}) {
    const isSub = !!outcome.parentOutcomeId;
    const status = outcome.leadStatusKey ? statuses.find((item) => item.key === outcome.leadStatusKey)?.label ?? outcome.leadStatusKey : null;
    return (
        <div className={cn("flex flex-wrap items-center justify-between gap-2 p-3", indent)}>
            <div className="flex min-w-0 items-center gap-2">
                {onToggle ? (
                    <button type="button" onClick={onToggle} aria-expanded={expanded} aria-label={`${expanded ? "Hide" : "Show"} sub-outcomes of ${outcome.name}`} className="rounded-sm">
                        <ChevronRight className={cn("size-4 transition-transform", expanded && "rotate-90")} aria-hidden />
                    </button>
                ) : <span className="size-4 shrink-0" aria-hidden />}
                <span className="truncate font-medium">{outcome.name}</span>
                {isSub && <Badge variant="outline">Sub-outcome</Badge>}
                {!outcome.isActive && <Badge variant="outline">Inactive</Badge>}
                {detail && <span className="text-xs text-muted-foreground">{detail}</span>}
                {status && <span className="text-xs text-muted-foreground">· Lead status → {status}</span>}
            </div>
            <div className="flex shrink-0 items-center gap-1">
                <Button variant="ghost" size="icon" aria-label={`Move ${outcome.name} up`} disabled={first} onClick={() => onMove(-1)}><ChevronUp className="size-4" /></Button>
                <Button variant="ghost" size="icon" aria-label={`Move ${outcome.name} down`} disabled={last} onClick={() => onMove(1)}><ChevronDown className="size-4" /></Button>
                {onAddSub && <Button variant="ghost" size="sm" onClick={onAddSub}><ListPlus className="size-4" />Sub-outcome</Button>}
                <Button variant="ghost" size="icon" aria-label={`Edit ${outcome.name}`} onClick={onEdit}><Pencil className="size-4" /></Button>
                <Button variant="ghost" size="icon" aria-label={`Delete ${outcome.name}`} onClick={onDelete}><Trash2 className="size-4" /></Button>
            </div>
        </div>
    );
}

function GroupDialog({ group, onClose, onSaved }: { group: Group | null; onClose: () => void; onSaved: (group: Group) => void }) {
    const [name, setName] = useState(group?.name ?? "");
    const [isActive, setIsActive] = useState(group?.isActive ?? true);
    const [saving, setSaving] = useState(false);
    const save = async () => {
        if (!name.trim()) return toast.error("Give the group a name");
        setSaving(true);
        try {
            const saved = group
                ? await apiFetch<Group>(`/disposition-groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ name, isActive }) })
                : await apiFetch<Group>("/disposition-groups", { method: "POST", body: JSON.stringify({ name, isActive }) });
            onSaved(saved);
            toast.success(group ? "Group saved" : "Group added");
        } catch (error: any) {
            toast.error(error?.message || "The group couldn't be saved");
        } finally {
            setSaving(false);
        }
    };
    return (
        <StandardDialog open onClose={onClose} title={group ? "Edit outcome group" : "Add outcome group"} maxWidth="xs"
            actions={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button disabled={saving} onClick={save}>{saving ? "Saving…" : "Save"}</Button></>}>
            <div className="space-y-3">
                <div className="space-y-1.5">
                    <Label htmlFor="disposition-group-name">Name</Label>
                    <Input id="disposition-group-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Sales call outcomes" />
                </div>
                <div className="flex items-center gap-2"><Switch id="disposition-group-active" checked={isActive} onCheckedChange={setIsActive} /><Label htmlFor="disposition-group-active">Active</Label></div>
            </div>
        </StandardDialog>
    );
}

function OutcomeDialog({ groupId, outcome, parent, fields, statuses, types, mappingEnabled, onClose, onSaved }: {
    groupId: string;
    outcome: Outcome | null;
    parent: Outcome | null;
    fields: AddedField[];
    statuses: LeadStatus[];
    types: OpportunityType[];
    mappingEnabled: boolean;
    onClose: () => void;
    onSaved: (outcome: Outcome) => void;
}) {
    const isSub = !!parent;
    const formFields = useMemo(() => dispositionFormFields(fields), [fields]);
    const keys = formFields.map((field) => field.key);
    const [name, setName] = useState(outcome?.name ?? "");
    const [isActive, setIsActive] = useState(outcome?.isActive ?? true);
    const [subOutcomeRequired, setSubOutcomeRequired] = useState(outcome?.subOutcomeRequired !== false);
    // A sub-outcome uses its outcome's fields and mapping until it gets its own.
    const [ownFields, setOwnFields] = useState(!isSub || !!outcome?.fieldSettings);
    const [modes, setModes] = useState<Record<string, DispositionFieldMode>>(() => {
        if (outcome && (!isSub || outcome.fieldSettings)) return effectiveFieldModes(outcome, null, keys);
        if (parent) return effectiveFieldModes(parent, null, keys);
        return Object.fromEntries(keys.map((key) => [key, ["interestLevel", "nextAction", "callbackAt", "notes"].includes(key) ? "SHOWN" : "HIDDEN"])) as Record<string, DispositionFieldMode>;
    });
    const [leadStatus, setLeadStatus] = useState<string>(() => {
        const value = outcome?.leadStatusKey;
        if (isSub && (value === null || value === undefined)) return SAME_AS_OUTCOME;
        return value ? value : NO_CHANGE;
    });
    const [ownStages, setOwnStages] = useState(!isSub || !!outcome?.opportunityStages);
    const [stages, setStages] = useState<Record<string, string>>(() => ({ ...(outcome?.opportunityStages ?? (parent?.opportunityStages ?? {})) }));
    const [saving, setSaving] = useState(false);

    const parentStatus = parent?.leadStatusKey ? statuses.find((item) => item.key === parent.leadStatusKey)?.label ?? parent.leadStatusKey : "Don't change";

    const save = async () => {
        if (!name.trim()) return toast.error(`Give the ${isSub ? "sub-outcome" : "outcome"} a name`);
        setSaving(true);
        const payload: Record<string, unknown> = {
            name,
            isActive,
            parentOutcomeId: parent?.id ?? null,
            fieldSettings: ownFields ? Object.fromEntries(keys.map((key) => [key, modes[key] ?? "HIDDEN"])) : null,
            leadStatusKey: leadStatus === SAME_AS_OUTCOME ? null : leadStatus === NO_CHANGE ? "" : leadStatus,
            opportunityStages: ownStages ? Object.fromEntries(types.map((type) => [type.id, stages[type.id] ?? ""])) : null,
        };
        if (!isSub) payload.subOutcomeRequired = subOutcomeRequired;
        try {
            const saved = outcome
                ? await apiFetch<Outcome>(`/disposition-outcomes/${outcome.id}`, { method: "PATCH", body: JSON.stringify(payload) })
                : await apiFetch<Outcome>(`/disposition-groups/${groupId}/outcomes`, { method: "POST", body: JSON.stringify(payload) });
            onSaved(saved);
            toast.success(outcome ? "Saved" : isSub ? "Sub-outcome added" : "Outcome added");
        } catch (error: any) {
            toast.error(error?.message || "It couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    const title = outcome ? `Edit ${isSub ? "sub-outcome" : "outcome"}` : isSub ? `Add a sub-outcome to ${parent!.name}` : "Add outcome";

    return (
        <StandardDialog open onClose={onClose} title={title} maxWidth="md" fullWidth
            actions={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button disabled={saving} onClick={save}>{saving ? "Saving…" : "Save"}</Button></>}>
            <div className="space-y-5">
                <div className="space-y-3">
                    <div className="space-y-1.5">
                        <Label htmlFor="disposition-outcome-name">Name</Label>
                        <Input id="disposition-outcome-name" value={name} onChange={(event) => setName(event.target.value)} placeholder={isSub ? "e.g. Wants fee details" : "e.g. Interested"} />
                    </div>
                    <div className="flex flex-wrap items-center gap-4">
                        <div className="flex items-center gap-2"><Switch id="disposition-outcome-active" checked={isActive} onCheckedChange={setIsActive} /><Label htmlFor="disposition-outcome-active">Active</Label></div>
                        {!isSub && <div className="flex items-center gap-2"><Switch id="disposition-sub-required" checked={subOutcomeRequired} onCheckedChange={setSubOutcomeRequired} /><Label htmlFor="disposition-sub-required">Agents must pick a sub-outcome (when it has any)</Label></div>}
                    </div>
                </div>

                <section className="space-y-2" aria-labelledby="disposition-fields-heading">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 id="disposition-fields-heading" className="text-sm font-semibold">Fields on the Disposition form</h3>
                        {isSub && <div className="flex items-center gap-2"><Switch id="disposition-own-fields" checked={ownFields} onCheckedChange={(checked) => { setOwnFields(checked); if (checked && parent) setModes(effectiveFieldModes(parent, null, keys)); }} /><Label htmlFor="disposition-own-fields">Own field settings</Label></div>}
                    </div>
                    {!ownFields ? (
                        <p className="text-sm text-muted-foreground">Uses the fields set on {parent?.name}.</p>
                    ) : (
                        <div className="divide-y rounded-md border">
                            {formFields.map((field) => (
                                <div key={field.key} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                                    <span className="text-sm">{field.label}{field.builtIn ? "" : " "}{!field.builtIn && <Badge variant="outline" className="ml-1">Added</Badge>}</span>
                                    <div role="radiogroup" aria-label={`${field.label} on this outcome`} className="inline-flex overflow-hidden rounded-md border">
                                        {(["HIDDEN", "SHOWN", "REQUIRED"] as DispositionFieldMode[]).map((mode) => (
                                            <button
                                                key={mode}
                                                type="button"
                                                role="radio"
                                                aria-checked={modes[field.key] === mode}
                                                onClick={() => setModes((current) => ({ ...current, [field.key]: mode }))}
                                                className={cn("px-2.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", modes[field.key] === mode ? "bg-primary text-primary-foreground" : "bg-background hover:bg-muted")}
                                            >
                                                {MODE_LABEL[mode]}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </section>

                <section className="space-y-3" aria-labelledby="disposition-mapping-heading">
                    <div>
                        <h3 id="disposition-mapping-heading" className="text-sm font-semibold">What this {isSub ? "sub-outcome" : "outcome"} updates</h3>
                        {!mappingEnabled && <p className="text-xs text-status-warning-foreground">Updates are switched off for this workspace (switch at the top of the page). These choices are kept and apply once it&apos;s on.</p>}
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="disposition-lead-status">Set lead status to</Label>
                        <Select value={leadStatus} onValueChange={setLeadStatus}>
                            <SelectTrigger id="disposition-lead-status" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                {isSub && <SelectItem value={SAME_AS_OUTCOME}>Same as {parent!.name} ({parentStatus})</SelectItem>}
                                <SelectItem value={NO_CHANGE}>Don&apos;t change</SelectItem>
                                {statuses.map((status) => <SelectItem key={status.key} value={status.key}>{status.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                    {types.length > 0 && (
                        <div className="space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-sm font-medium">Move the opportunity to stage</span>
                                {isSub && <div className="flex items-center gap-2"><Switch id="disposition-own-stages" checked={ownStages} onCheckedChange={setOwnStages} /><Label htmlFor="disposition-own-stages">Own stage settings</Label></div>}
                            </div>
                            <p className="text-xs text-muted-foreground">Only when the outcome is logged for an opportunity (its page or a call on it). Stages are per opportunity type.</p>
                            {!ownStages ? (
                                <p className="text-sm text-muted-foreground">Uses the stages set on {parent?.name}.</p>
                            ) : types.map((type) => (
                                <div key={type.id} className="grid grid-cols-1 items-center gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
                                    <Label htmlFor={`disposition-stage-${type.id}`} className="font-normal">{type.name}</Label>
                                    <Select value={stages[type.id] || NO_CHANGE} onValueChange={(value) => setStages((current) => ({ ...current, [type.id]: value === NO_CHANGE ? "" : value }))}>
                                        <SelectTrigger id={`disposition-stage-${type.id}`} className="w-full"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value={NO_CHANGE}>Don&apos;t change</SelectItem>
                                            {(type.stages ?? []).map((stage) => <SelectItem key={stage.id} value={stage.id}>{stage.name}</SelectItem>)}
                                        </SelectContent>
                                    </Select>
                                </div>
                            ))}
                        </div>
                    )}
                    <p className="text-xs text-muted-foreground">Fields linked to a lead or opportunity field (Fields tab) are written too.</p>
                </section>
            </div>
        </StandardDialog>
    );
}

function FieldDialog({ field, customFields, onClose, onSaved }: { field: AddedField | null; customFields: CustomField[]; onClose: () => void; onSaved: (field: AddedField) => void }) {
    const [label, setLabel] = useState(field?.label ?? "");
    const [type, setType] = useState<DispositionFieldType>(field?.type ?? "TEXT");
    const [options, setOptions] = useState((field?.options ?? []).join("\n"));
    const [targetEntity, setTargetEntity] = useState<string>(field?.targetEntity ?? NONE);
    const [targetField, setTargetField] = useState<string>(field?.targetField ?? "");
    const [isActive, setIsActive] = useState(field?.isActive ?? true);
    const [saving, setSaving] = useState(false);
    const hasOptions = type === "DROPDOWN" || type === "MULTI_SELECT";
    const targetOptions = targetEntity === "LEAD" || targetEntity === "OPPORTUNITY"
        ? [
            ...DISPOSITION_TARGET_FIELDS[targetEntity],
            ...customFields.filter((item) => item.objectType === targetEntity).map((item) => ({ key: `customFields.${item.key}`, label: `${item.label} (custom)` })),
        ]
        : [];

    const save = async () => {
        if (!label.trim()) return toast.error("Give the field a name");
        if (targetEntity !== NONE && !targetField) return toast.error("Choose the field to write into, or choose Don't write anywhere");
        setSaving(true);
        const payload = {
            label,
            ...(field ? {} : { type }),
            options: hasOptions ? options.split("\n").map((item) => item.trim()).filter(Boolean) : [],
            targetEntity: targetEntity === NONE ? null : targetEntity,
            targetField: targetEntity === NONE ? null : targetField,
            isActive,
        };
        try {
            const saved = field
                ? await apiFetch<AddedField>(`/disposition-fields/${field.id}`, { method: "PATCH", body: JSON.stringify(payload) })
                : await apiFetch<AddedField>("/disposition-fields", { method: "POST", body: JSON.stringify(payload) });
            onSaved(saved);
            toast.success(field ? "Field saved" : "Field added. Choose on each outcome whether it shows.");
        } catch (error: any) {
            toast.error(error?.message || "The field couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    return (
        <StandardDialog open onClose={onClose} title={field ? `Edit ${field.label}` : "Add a field"} maxWidth="sm" fullWidth
            actions={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button disabled={saving} onClick={save}>{saving ? "Saving…" : "Save"}</Button></>}>
            <div className="space-y-3">
                <div className="space-y-1.5">
                    <Label htmlFor="disposition-field-label">Name</Label>
                    <Input id="disposition-field-label" value={label} onChange={(event) => setLabel(event.target.value)} placeholder="e.g. Preferred course" />
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="disposition-field-type">Type</Label>
                    <Select value={type} onValueChange={(value) => setType(value as DispositionFieldType)} disabled={!!field}>
                        <SelectTrigger id="disposition-field-type" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>{DISPOSITION_FIELD_TYPES.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
                    </Select>
                    {field && <p className="text-xs text-muted-foreground">The type can&apos;t change once added, so saved answers keep their meaning.</p>}
                </div>
                {hasOptions && (
                    <div className="space-y-1.5">
                        <Label htmlFor="disposition-field-options">Options (one per line)</Label>
                        <Textarea id="disposition-field-options" rows={4} value={options} onChange={(event) => setOptions(event.target.value)} placeholder={"MBA\nBBA\nMCA"} />
                    </div>
                )}
                <div className="space-y-1.5">
                    <Label htmlFor="disposition-field-target-entity">Also write the answer into</Label>
                    <Select value={targetEntity} onValueChange={(value) => { setTargetEntity(value); setTargetField(""); }}>
                        <SelectTrigger id="disposition-field-target-entity" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value={NONE}>Don&apos;t write anywhere</SelectItem>
                            <SelectItem value="LEAD">A lead field</SelectItem>
                            <SelectItem value="OPPORTUNITY">An opportunity field</SelectItem>
                        </SelectContent>
                    </Select>
                </div>
                {targetEntity !== NONE && (
                    <div className="space-y-1.5">
                        <Label htmlFor="disposition-field-target">{targetEntity === "LEAD" ? "Lead field" : "Opportunity field"}</Label>
                        <Select value={targetField} onValueChange={setTargetField}>
                            <SelectTrigger id="disposition-field-target" className="w-full"><SelectValue placeholder="Choose a field" /></SelectTrigger>
                            <SelectContent>{targetOptions.map((item) => <SelectItem key={item.key} value={item.key}>{item.label}</SelectItem>)}</SelectContent>
                        </Select>
                        <p className="text-xs text-muted-foreground">Written only when the workspace switch is on and the agent filled the field in. A blank answer changes nothing.</p>
                    </div>
                )}
                <div className="flex items-center gap-2"><Switch id="disposition-field-active" checked={isActive} onCheckedChange={setIsActive} /><Label htmlFor="disposition-field-active">Active</Label></div>
            </div>
        </StandardDialog>
    );
}

export default function CallDispositionsSettingsPage() {
    return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><CallOutcomesSettings /></ModuleGate>;
}
