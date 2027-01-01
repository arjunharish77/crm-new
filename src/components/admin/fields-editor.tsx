"use client";

import { useCallback, useEffect, useState } from "react";
import { withArticle } from "@/lib/display/article";
import { closestCenter, DndContext, DragEndEvent, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useConfirm } from "@/components/common/dialogs-provider";
import { UsedByList } from "@/components/common/used-by-note";
import { ErrorState } from "@/components/common/error-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EmptyState } from "@/components/common/empty-state";
import { DependsOnPanel, RulesPanel, rulesDraftOf, type ParentChoice, type RulesDraft } from "@/components/admin/field-rule-tabs";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { humanizeEnum } from "@/lib/display/status";
import { fieldValuesLine, type FieldUsage } from "@/lib/custom-field-usage";
import { carryOptionRenames, cleanFieldRules, cleanOptionParents, fieldRuleKind, isDropdownType, renameInOptionParents, type FieldDependency, type FieldRules } from "@/lib/field-rules";

// The one custom-field editor (UI/UX plan §11.7): Settings › Objects & fields for fields on every
// lead, opportunity, activity or application, and the opportunity-type, activity-type and program pages
// for fields on one type. Both are rows in FieldDefinition (a type's fields carry its id), so both use
// /api/custom-fields. It replaced three editors with different payloads and contradicting
// delete warnings; what is stored is unchanged.

export type ObjectType = "LEAD" | "OPPORTUNITY" | "ACTIVITY" | "APPLICATION";
export type FieldScope = { entityType: "OPPORTUNITY_TYPE" | "ACTIVITY_TYPE" | "PROGRAM"; typeId: string; typeName: string };

type Field = {
    id: string;
    key: string;
    label: string;
    type: string;
    fieldType: string;
    required: boolean;
    options: string[];
    order: number;
    entityTypeId: string | null;
    // New values from ads, the API, webhooks and files become options by themselves.
    addNewValues?: boolean;
    // Validation rules and the dropdown this field's choices depend on (leads and opportunities; null when none).
    rules?: FieldRules | null;
    dependsOn?: FieldDependency | null;
};

// Only types that are stored as themselves ("Text area" was saved as plain text, so it isn't offered).
const FIELD_TYPES = [
    { value: "TEXT", label: "Text" },
    { value: "NUMBER", label: "Number" },
    { value: "DATE", label: "Date" },
    { value: "DATETIME", label: "Date and time" },
    { value: "DROPDOWN", label: "Dropdown" },
    { value: "MULTI_SELECT", label: "Multi-select" },
    { value: "BOOLEAN", label: "Checkbox" },
    { value: "EMAIL", label: "Email" },
    { value: "PHONE", label: "Phone" },
    { value: "URL", label: "Web address" },
];
const HAS_OPTIONS = new Set(["DROPDOWN", "MULTI_SELECT"]);

function typeLabel(field: Field) {
    const stored = field.type === "SELECT" ? "DROPDOWN" : field.type === "CHECKBOX" ? "BOOLEAN" : field.type;
    return FIELD_TYPES.find((item) => item.value === stored)?.label ?? humanizeEnum(stored);
}

function keyFromLabel(label: string) {
    return label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
}

const NOUN: Record<ObjectType, string> = { LEAD: "lead", OPPORTUNITY: "opportunity", ACTIVITY: "activity", APPLICATION: "application" };
const TYPES_AT: Partial<Record<ObjectType, string>> = { OPPORTUNITY: "/opportunity-types", ACTIVITY: "/activity-types", APPLICATION: "/catalog/programs" };

export function FieldsEditor({ objectType, scope }: { objectType: ObjectType; scope?: FieldScope }) {
    const confirm = useConfirm();
    const [fields, setFields] = useState<Field[] | null>(null);
    // Every field of the record type (a type's page lists only its own): the dropdowns a field can depend on.
    const [allFields, setAllFields] = useState<Field[]>([]);
    const [failed, setFailed] = useState(false);
    const [typeNames, setTypeNames] = useState<Record<string, string>>({});
    const [editing, setEditing] = useState<Field | "new" | null>(null);
    const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));

    const nextSignal = useAbortableRequest();
    const load = useCallback(async () => {
        const signal = nextSignal();
        setFailed(false);
        try {
            const rows = await apiFetch<Field[]>(`/custom-fields?objectType=${objectType}`, { signal });
            const list = (Array.isArray(rows) ? rows : [])
                .filter((field) => (scope ? field.entityTypeId === scope.typeId : true))
                .sort((a, b) => (a.entityTypeId ? 1 : 0) - (b.entityTypeId ? 1 : 0) || a.order - b.order);
            setAllFields(Array.isArray(rows) ? rows : []);
            setFields(list);
        } catch {
            if (!signal.aborted) setFailed(true);
        }
    }, [objectType, scope, nextSignal]);
    useEffect(() => { setFields(null); load(); }, [load]);

    // Names for "Only for <type>" on the workspace list.
    useEffect(() => {
        const from = TYPES_AT[objectType];
        if (scope || !from) return;
        apiFetch<any[]>(from)
            .then((rows) => setTypeNames(Object.fromEntries((Array.isArray(rows) ? rows : []).map((row) => [row.id, row.name]))))
            .catch(() => setTypeNames({}));
    }, [objectType, scope]);

    const remove = async (field: Field) => {
        // What uses it, told before the question. Not knowing never stops an admin from deleting.
        const usage = await apiFetch<FieldUsage>(`/custom-fields/${field.id}/usage`).catch(() => null);
        const ok = await confirm({
            title: `Delete “${field.label}”?`,
            description: "It's removed from forms, records, filters and imports. Values already saved stay in the database but are no longer shown, and the field can't be brought back here.",
            body: <FieldUsageNote usage={usage} record={objectType} />,
            confirmLabel: "Delete field",
            destructive: true,
        });
        if (!ok) return;
        try {
            await apiFetch(`/custom-fields/${field.id}`, { method: "DELETE" });
            toast.success(`“${field.label}” deleted`);
            load();
        } catch (error: any) {
            toast.error(error?.message || "The field couldn't be deleted");
        }
    };

    const onDragEnd = (event: DragEndEvent) => {
        const { active, over } = event;
        if (!fields || !over || active.id === over.id) return;
        const previous = fields;
        const next = arrayMove(fields, fields.findIndex((field) => field.id === active.id), fields.findIndex((field) => field.id === over.id));
        setFields(next);
        apiFetch(`/type-custom-fields/reorder/${scope?.typeId ?? objectType}`, { method: "PUT", body: JSON.stringify({ ids: next.map((field) => field.id) }) })
            .catch(() => { setFields(previous); toast.error("The new order couldn't be saved"); });
    };

    return (
        <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-muted-foreground">
                    {scope
                        ? `Fields only on ${scope.typeName}. Fields on every ${NOUN[objectType]} are in Settings › Objects & fields.`
                        : `Fields on every ${NOUN[objectType]}. Drag a row to change the order on forms and records.`}
                </p>
                <Button size="sm" onClick={() => setEditing("new")}><Plus className="size-4" />Add field</Button>
            </div>
            {failed ? (
                <ErrorState variant="inline" description="The fields couldn't be loaded." onRetry={load} />
            ) : fields === null ? (
                <Skeleton className="h-28 w-full" aria-busy="true" />
            ) : fields.length === 0 ? (
                <EmptyState variant="inline" title="No custom fields yet" action={<Button size="sm" variant="outline" onClick={() => setEditing("new")}><Plus className="size-4" />Add field</Button>} />
            ) : (
                <div className="overflow-hidden rounded-lg border bg-card">
                    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead className="w-8 pr-0"><span className="sr-only">Order</span></TableHead>
                                    <TableHead>Field</TableHead>
                                    <TableHead>Type</TableHead>
                                    <TableHead className="max-sm:hidden">Key</TableHead>
                                    <TableHead><span className="sr-only">Actions</span></TableHead>
                                </TableRow>
                            </TableHeader>
                            <SortableContext items={fields.map((field) => field.id)} strategy={verticalListSortingStrategy}>
                                <TableBody autoPage={false}>
                                    {fields.map((field) => (
                                        <FieldRow
                                            key={field.id}
                                            field={field}
                                            appliesTo={field.entityTypeId && !scope ? `Only for ${typeNames[field.entityTypeId] ?? (objectType === "APPLICATION" ? "one program" : "one type")}` : null}
                                            onEdit={() => setEditing(field)}
                                            onDelete={() => remove(field)}
                                        />
                                    ))}
                                </TableBody>
                            </SortableContext>
                        </Table>
                    </DndContext>
                </div>
            )}
            {editing ? (
                <FieldDialog
                    field={editing === "new" ? null : editing}
                    objectType={objectType}
                    scope={scope}
                    existingKeys={allFields.map((field) => field.key)}
                    allFields={allFields}
                    onClose={() => setEditing(null)}
                    onSaved={() => { setEditing(null); load(); }}
                />
            ) : null}
        </div>
    );
}

// One line per field (settings standard, 24 Dec 2026): the name, what it holds and its key side by side.
function FieldRow({ field, appliesTo, onEdit, onDelete }: { field: Field; appliesTo: string | null; onEdit: () => void; onDelete: () => void }) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: field.id });
    return (
        <TableRow ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={isDragging ? "relative z-10 bg-card shadow-menu" : "bg-card"}>
            <TableCell className="w-8 pr-0">
                <button type="button" className="flex cursor-grab items-center rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Move ${field.label}`} {...attributes} {...listeners}>
                    <GripVertical className="size-4" aria-hidden />
                </button>
            </TableCell>
            <TableCell className="w-full whitespace-normal sm:max-w-0">
                <div className="flex min-w-0 items-center gap-x-1.5 gap-y-0.5 max-sm:flex-wrap">
                    <span className="min-w-0 font-medium sm:truncate">{field.label}</span>
                    {field.required ? <Badge tone="neutral">Required</Badge> : null}
                    {field.rules ? <Badge tone="neutral">Rules</Badge> : null}
                    {field.dependsOn ? <Badge tone="neutral">Depends on {field.dependsOn.parentLabel}</Badge> : null}
                    {appliesTo ? <Badge tone="info">{appliesTo}</Badge> : null}
                </div>
            </TableCell>
            <TableCell className="text-muted-foreground max-sm:whitespace-normal">{typeLabel(field)}{field.options?.length ? ` · ${field.options.length} options` : ""}</TableCell>
            <TableCell className="text-muted-foreground max-sm:hidden"><code className="font-mono text-xs">{field.key}</code></TableCell>
            <TableCell className="py-0.5">
                <div className="flex items-center justify-end gap-0.5">
                    <IconButton label={`Edit ${field.label}`} onClick={onEdit}><Pencil className="size-4" /></IconButton>
                    <IconButton label={`Delete ${field.label}`} onClick={onDelete} className="text-muted-foreground hover:text-destructive"><Trash2 className="size-4" /></IconButton>
                </div>
            </TableCell>
        </TableRow>
    );
}

/** In the delete window: how many records have a value, and what is set up with the field. */
function FieldUsageNote({ usage, record }: { usage: FieldUsage | null; record: ObjectType }) {
    if (!usage) return <p>The CRM couldn&apos;t check where this field is used. Look at your forms, automations and views before you delete it.</p>;
    return (
        <div className="space-y-2">
            <p className="font-medium">{fieldValuesLine(usage.records, record)}</p>
            <UsedByList uses={usage.uses} advice="Change these first. They can't use the field after it's deleted." />
            {usage.uses.length && usage.sharedKey ? <p className="text-muted-foreground">Another field has the same key, so some of these may be about that one.</p> : null}
            {usage.uses.length ? null : <p className="text-muted-foreground">Nothing else that is set up uses it.</p>}
        </div>
    );
}

// Asks before typed text is lost: Escape, a click outside and the close button (design system, section 5).
function DismissGuard({ dirty, pending }: { dirty: boolean; pending: boolean }) {
    useEditorDismissGuard(dirty, pending);
    return null;
}

const optionLines = (text: string) => text.split("\n").map((option) => option.trim()).filter(Boolean);

function FieldDialog({ field, objectType, scope, existingKeys, allFields, onClose, onSaved }: {
    field: Field | null;
    objectType: ObjectType;
    scope?: FieldScope;
    existingKeys: string[];
    allFields: Field[];
    onClose: () => void;
    onSaved: () => void;
}) {
    const storedType = field ? (field.type === "SELECT" ? "DROPDOWN" : field.type === "CHECKBOX" ? "BOOLEAN" : field.type) : "TEXT";
    const [label, setLabel] = useState(field?.label ?? "");
    const [key, setKey] = useState(field?.key ?? "");
    const [keyTouched, setKeyTouched] = useState(!!field);
    const [type, setType] = useState(storedType);
    const [required, setRequired] = useState(field?.required ?? false);
    const [options, setOptions] = useState((field?.options ?? []).join("\n"));
    const [addNewValues, setAddNewValues] = useState(field?.addNewValues ?? false);
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [saving, setSaving] = useState(false);
    // Rules and dependent choices are for the fields of leads, opportunities and applications.
    const extras = objectType !== "ACTIVITY";
    const [tab, setTab] = useState("field");
    const [rules, setRules] = useState<RulesDraft>(() => rulesDraftOf(field?.rules));
    const [parentId, setParentId] = useState(field?.dependsOn?.parentId ?? "");
    const [optionParents, setOptionParents] = useState<Record<string, string[]>>(() => field?.dependsOn?.optionParents ?? {});
    const [opened] = useState(() => JSON.stringify([field?.label ?? "", field?.key ?? "", storedType, field?.required ?? false, (field?.options ?? []).join("\n"), rulesDraftOf(field?.rules), field?.dependsOn?.parentId ?? "", field?.dependsOn?.optionParents ?? {}, field?.addNewValues ?? false]));

    const effectiveKey = keyTouched ? key : keyFromLabel(label);
    const optionList = optionLines(options);
    const hasRules = extras && !!fieldRuleKind(type);
    const canDepend = extras && isDropdownType(type);
    const dirty = JSON.stringify([label, field ? field.key : key, type, required, options, rules, parentId, optionParents, addNewValues]) !== opened;

    // A reworded option keeps what it is ticked for.
    const changeOptions = (text: string) => {
        const renames = carryOptionRenames(optionList, optionLines(text));
        if (Object.keys(renames).length) setOptionParents((current) => renameInOptionParents(current, renames, {}));
        setOptions(text);
    };

    // The dropdowns this field may depend on: of the same record type, on every record this field is
    // on, and not one that already depends on this field (directly or through another).
    const ownTypeId = field ? field.entityTypeId : scope?.typeId ?? null;
    const dependsOnThis = (candidate: Field) => {
        for (let at: Field | undefined = candidate, steps = 0; at && steps < 50; steps++) {
            const up: string | undefined = at.dependsOn?.parentId;
            if (!up) return false;
            if (field && up === field.id) return true;
            at = allFields.find((item) => item.id === up);
        }
        return false;
    };
    const parents: ParentChoice[] = allFields
        .filter((candidate) => candidate.id !== field?.id && isDropdownType(candidate.type) && (!candidate.entityTypeId || candidate.entityTypeId === ownTypeId) && !dependsOnThis(candidate))
        .map((candidate) => ({ id: candidate.id, label: candidate.label, options: candidate.options ?? [] }));

    const save = async (event: React.FormEvent) => {
        event.preventDefault();
        const next: Record<string, string> = {};
        if (label.trim().length < 2) next.label = "Enter a name of at least 2 characters.";
        if (!field) {
            if (!/^[a-z][a-z0-9_]{1,59}$/.test(effectiveKey)) next.key = "Use 2–60 lowercase letters, numbers or underscores, starting with a letter.";
            else if (existingKeys.includes(effectiveKey)) next.key = "Another field already uses this key.";
        }
        if (HAS_OPTIONS.has(type) && optionList.length === 0) next.options = "Add at least one option, one per line.";
        if (new Set(optionList).size !== optionList.length) next.options = "Each option must be different.";
        const cleanedRules = hasRules ? cleanFieldRules(type, rules) : { rules: null, problem: null };
        if (cleanedRules.problem) next.rules = cleanedRules.problem;
        if (canDepend && parentId && !parents.some((parent) => parent.id === parentId)) next.dependsOn = "The field it depends on is no longer available. Choose another, or Nothing.";
        setErrors(next);
        if (Object.keys(next).length) {
            // Show the tab that holds the first thing to fix.
            setTab(next.label || next.key || next.options ? "field" : next.rules ? "rules" : "depends");
            return;
        }
        setSaving(true);
        try {
            const body: Record<string, unknown> = { label: label.trim(), type, required, options: HAS_OPTIONS.has(type) ? optionList : null, addNewValues: HAS_OPTIONS.has(type) && addNewValues };
            // What the list was when this opened: options that came in meanwhile are kept.
            if (field) body.knownOptions = field.options ?? [];
            if (extras) {
                body.rules = cleanedRules.rules;
                body.dependsOn = canDepend && parentId ? { parentId, optionParents: cleanOptionParents(optionList, optionParents) } : null;
            }
            if (field) {
                await apiFetch(`/custom-fields/${field.id}`, { method: "PATCH", body: JSON.stringify(body) });
            } else {
                await apiFetch("/custom-fields", {
                    method: "POST",
                    body: JSON.stringify({ ...body, key: effectiveKey, objectType, ...(scope ? { entityType: scope.entityType, entityTypeId: scope.typeId } : {}) }),
                });
            }
            toast.success(field ? "Field saved" : `“${label.trim()}” added`);
            onSaved();
        } catch (error: any) {
            setErrors({ form: error?.message || "The field couldn't be saved." });
        } finally {
            setSaving(false);
        }
    };

    const fieldTab = (
        <>
                <div className="space-y-1.5">
                    <Label htmlFor="field-label">Name</Label>
                    <Input id="field-label" value={label} onChange={(event) => setLabel(event.target.value)} placeholder="For example, Budget or Start date" aria-invalid={!!errors.label || undefined} aria-describedby={errors.label ? "field-label-error" : undefined} autoFocus />
                    {errors.label ? <p id="field-label-error" className="text-sm text-destructive">{errors.label}</p> : null}
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="field-key">Key</Label>
                    <Input id="field-key" value={effectiveKey} disabled={!!field} onChange={(event) => { setKeyTouched(true); setKey(event.target.value); }} className="font-mono" aria-invalid={!!errors.key || undefined} aria-describedby="field-key-help" />
                    <p id="field-key-help" className={errors.key ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
                        {errors.key ?? (field ? "The key can't change: saved values, imports and the API use it." : "Used by imports, the API and automations. It can't change after the field is added.")}
                    </p>
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="field-type">Type</Label>
                    <Select value={type} onValueChange={setType}>
                        <SelectTrigger id="field-type" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>{FIELD_TYPES.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
                    </Select>
                    {field && type !== storedType ? <p className="text-sm text-status-warning-foreground">Values already saved are kept as they are and may not fit the new type.</p> : null}
                </div>
                {HAS_OPTIONS.has(type) ? (
                    <div className="space-y-1.5">
                        <Label htmlFor="field-options">Options, one per line</Label>
                        <Textarea id="field-options" rows={4} value={options} onChange={(event) => changeOptions(event.target.value)} aria-invalid={!!errors.options || undefined} aria-describedby={errors.options ? "field-options-error" : undefined} />
                        {errors.options ? <p id="field-options-error" className="text-sm text-destructive">{errors.options}</p> : null}
                        <label className="flex items-center gap-2 pt-1 text-sm">
                            <Switch checked={addNewValues} onCheckedChange={setAddNewValues} aria-describedby="field-add-new-help" />
                            Add new values by themselves
                        </label>
                        <p id="field-add-new-help" className="text-sm text-muted-foreground">A new value that comes in from ads, the API, webhooks or a file becomes an option. Values from a screen, a form or an AI app are not added.</p>
                    </div>
                ) : null}
                <label className="flex items-center gap-2 text-sm">
                    <Switch checked={required} onCheckedChange={setRequired} />
                    Required on forms
                </label>
        </>
    );

    return (
        <StandardDialog
            open
            onClose={() => { if (!saving) onClose(); }}
            title={field ? `Edit “${field.label}”` : scope ? `Add a field to ${scope.typeName}` : `Add ${withArticle(NOUN[objectType])} field`}
            maxWidth="sm"
            actions={<>
                <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
                <Button type="submit" form="field-dialog-form" isLoading={saving}>{field ? "Save changes" : "Add field"}</Button>
            </>}
        >
            <DismissGuard dirty={dirty} pending={saving} />
            <form id="field-dialog-form" onSubmit={save} className="space-y-4" noValidate>
                {hasRules || canDepend ? (
                    // The current tab is kept in the window, not the address: it is one step of one edit.
                    <Tabs value={tab === "rules" && !hasRules ? "field" : tab === "depends" && !canDepend ? "field" : tab} onValueChange={setTab}>
                        <TabsList aria-label="Parts of the field">
                            <TabsTrigger value="field">Field</TabsTrigger>
                            {hasRules ? <TabsTrigger value="rules">Rules</TabsTrigger> : null}
                            {canDepend ? <TabsTrigger value="depends">Depends on</TabsTrigger> : null}
                        </TabsList>
                        <TabsContent value="field" className="mt-3 space-y-4">{fieldTab}</TabsContent>
                        {hasRules ? (
                            <TabsContent value="rules" className="mt-3">
                                <RulesPanel type={type} label={label} draft={rules} onChange={setRules} error={errors.rules} />
                            </TabsContent>
                        ) : null}
                        {canDepend ? (
                            <TabsContent value="depends" className="mt-3">
                                <DependsOnPanel label={label} options={optionList} parents={parents} parentId={parentId} onParentChange={setParentId} optionParents={optionParents} onOptionParentsChange={setOptionParents} error={errors.dependsOn} />
                            </TabsContent>
                        ) : null}
                    </Tabs>
                ) : fieldTab}
                {errors.form ? <p role="alert" className="text-sm text-destructive">{errors.form}</p> : null}
            </form>
        </StandardDialog>
    );
}
