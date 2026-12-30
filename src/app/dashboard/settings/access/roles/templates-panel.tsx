"use client";

import { PanelHeader } from "@/components/layout/panel-header";
import { ErrorState } from "@/components/common/error-state";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Plus, Pencil, Trash2, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/common/empty-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StandardDialog } from "@/components/common/standard-dialog";
import { moveRadio } from "@/components/common/page-tabs";
import { cn } from "@/lib/utils";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useConfirmDelete } from "@/components/common/used-by-note";
import { humanizeEnum } from "@/lib/display/status";
import { TEMPLATE_BASE_FIELDS, TEMPLATE_FIELD_RULES_HELP } from "@/lib/template-fields";
import { differs, UnsavedGuard } from "../../components/unsaved-guard";

type FieldAccess = "editable" | "readonly" | "hidden";
type ActionKey = "view" | "create" | "edit" | "delete" | "import" | "export";

type FieldDef = {
    key: string;
    label: string;
    type?: string;
};

type PermissionTemplate = {
    id: string;
    name: string;
    description?: string | null;
    isActive: boolean;
    permissions: TemplatePermissions;
    createdAt: string;
    updatedAt: string;
};

type TemplatePermissions = {
    actions?: Record<string, Partial<Record<ActionKey, boolean>>>;
    fieldPermissions?: Record<string, Record<string, FieldAccess>>;
};

const ACTIONS: { key: ActionKey; label: string }[] = [
    { key: "view", label: "View" },
    { key: "create", label: "Create" },
    { key: "edit", label: "Edit" },
    { key: "delete", label: "Delete" },
    { key: "import", label: "Import" },
    { key: "export", label: "Export" },
];

// Applications are never deleted by a person, and only admins import them.
const actionsOf = (scope: string) => (scope === "application" ? ACTIONS.filter((action) => action.key !== "delete" && action.key !== "import") : ACTIONS);

// The built-in fields, shared with the access check (lib/template-fields.ts).
const BASE_FIELDS: Record<string, FieldDef[]> = TEMPLATE_BASE_FIELDS;

const defaultPermissions = (): TemplatePermissions => ({ actions: {}, fieldPermissions: {} });

const FIELD_ACCESS: FieldAccess[] = ["editable", "readonly", "hidden"];

function accessLabel(value: FieldAccess) {
    if (value === "readonly") return "Read only";
    if (value === "hidden") return "Hidden";
    return "Editable";
}

function normalizePermissions(value: unknown): TemplatePermissions {
    if (!value || typeof value !== "object") return defaultPermissions();
    const permissions = value as TemplatePermissions;
    return {
        actions: permissions.actions ?? {},
        fieldPermissions: permissions.fieldPermissions ?? {},
    };
}

export function PermissionTemplatesPanel({ embedded }: { embedded?: boolean }) {
    const confirmDelete = useConfirmDelete();
    const [templates, setTemplates] = useState<PermissionTemplate[]>([]);
    const [opportunityTypes, setOpportunityTypes] = useState<any[]>([]);
    const [activityTypes, setActivityTypes] = useState<any[]>([]);
    // Custom fields can be hidden or made read-only per scope, like the built-in ones.
    const [customFields, setCustomFields] = useState<any[]>([]);
    const applicationsOn = useModuleEnabled("PRODUCT_CATALOG");
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [dialogOpen, setDialogOpen] = useState(false);
    const [editing, setEditing] = useState<PermissionTemplate | null>(null);
    const [name, setName] = useState("");
    const [description, setDescription] = useState("");
    const [isActive, setIsActive] = useState(true);
    const [permissions, setPermissions] = useState<TemplatePermissions>(defaultPermissions());
    // What the window opened with, to ask before typed changes are thrown away.
    const [opened, setOpened] = useState<unknown>(null);
    const [saving, setSaving] = useState(false);
    const [selectedScope, setSelectedScope] = useState("lead");
    const [fieldSearch, setFieldSearch] = useState("");

    const loadData = useCallback(async () => {
        setLoading(true);
        setLoadError(null);
        try {
            const [templateData, oppTypeData, activityTypeData, customFieldData] = await Promise.all([
                apiFetch("/permission-templates"),
                apiFetch("/opportunity-types"),
                apiFetch("/activity-types"),
                apiFetch("/custom-fields").catch(() => []),
            ]);
            setCustomFields(Array.isArray(customFieldData) ? customFieldData.filter((field: any) => field.isActive !== false) : []);
            setTemplates(Array.isArray(templateData) ? templateData.map((template) => ({ ...template, permissions: normalizePermissions(template.permissions) })) : []);
            setOpportunityTypes(Array.isArray(oppTypeData) ? oppTypeData : []);
            setActivityTypes(Array.isArray(activityTypeData) ? activityTypeData : []);
        } catch (error: any) {
            setLoadError(error.message || "Failed to load permission templates");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        loadData();
    }, [loadData]);

    const scopes = useMemo(() => {
        const customFor = (objectType: string, typeId?: string): FieldDef[] => customFields
            .filter((field) => field.objectType === objectType && (!field.entityTypeId || field.entityTypeId === typeId || objectType === "APPLICATION"))
            .map((field) => ({ key: field.key, label: field.label, type: `Custom (${String(field.fieldType ?? field.type ?? "text").toLowerCase()})` }));
        return [
            { key: "lead", label: "Lead", subtitle: "Lead fields", fields: [...BASE_FIELDS.lead, ...customFor("LEAD")] },
            ...opportunityTypes.map((type) => ({
                key: `opportunity:${type.id}`,
                label: type.name,
                subtitle: "Opportunity type",
                fields: [...BASE_FIELDS.opportunity, ...customFor("OPPORTUNITY", type.id)],
            })),
            ...activityTypes.map((type) => ({
                key: `activity:${type.id}`,
                label: type.name,
                subtitle: "Activity type",
                fields: [...BASE_FIELDS.activity, ...customFor("ACTIVITY", type.id)],
            })),
            // One entry for the applications of every program, with the fields of all of them.
            ...(applicationsOn ? [{ key: "application", label: "Application", subtitle: "Every program", fields: [...BASE_FIELDS.application, ...customFor("APPLICATION")] }] : []),
        ];
    }, [activityTypes, opportunityTypes, customFields, applicationsOn]);

    const activeScope = scopes.find((scope) => scope.key === selectedScope) ?? scopes[0];
    const fieldQuery = fieldSearch.trim().toLowerCase();
    const visibleFields = (activeScope?.fields ?? []).filter((field) => !fieldQuery || field.label.toLowerCase().includes(fieldQuery));
    const restrictedCount = (activeScope?.fields ?? []).filter((field) => (permissions.fieldPermissions?.[activeScope.key]?.[field.key] ?? "editable") !== "editable").length;

    const openCreate = () => {
        setEditing(null);
        setName("");
        setDescription("");
        setIsActive(true);
        setPermissions(defaultPermissions());
        setOpened({ name: "", description: "", isActive: true, permissions: defaultPermissions() });
        setSelectedScope("lead");
        setFieldSearch("");
        setDialogOpen(true);
    };

    const openEdit = (template: PermissionTemplate) => {
        setEditing(template);
        setName(template.name);
        setDescription(template.description ?? "");
        setIsActive(template.isActive);
        setPermissions(normalizePermissions(template.permissions));
        setOpened({ name: template.name, description: template.description ?? "", isActive: template.isActive, permissions: normalizePermissions(template.permissions) });
        setSelectedScope("lead");
        setFieldSearch("");
        setDialogOpen(true);
    };

    const setAction = (scope: string, action: ActionKey, checked: boolean) => {
        setPermissions((current) => ({
            ...current,
            actions: {
                ...(current.actions ?? {}),
                [scope]: {
                    ...((current.actions ?? {})[scope] ?? {}),
                    [action]: checked,
                },
            },
        }));
    };

    const setFieldAccess = (scope: string, field: string, access: FieldAccess) => {
        setPermissions((current) => ({
            ...current,
            fieldPermissions: {
                ...(current.fieldPermissions ?? {}),
                [scope]: {
                    ...((current.fieldPermissions ?? {})[scope] ?? {}),
                    [field]: access,
                },
            },
        }));
    };

    const handleSave = async () => {
        if (!name.trim()) {
            toast.error("Template name is required");
            return;
        }
        const payload = { name: name.trim(), description, isActive, permissions };
        setSaving(true);
        try {
            if (editing) {
                const result = await apiFetch<{ pendingApproval?: boolean }>(`/permission-templates/${editing.id}`, { method: "PATCH", body: JSON.stringify(payload) });
                toast.success(result?.pendingApproval ? "Change submitted; a different admin must approve it before it takes effect." : "Permission template updated");
            } else {
                await apiFetch("/permission-templates", { method: "POST", body: JSON.stringify(payload) });
                toast.success("Permission template created");
            }
            setDialogOpen(false);
            loadData();
        } catch (error: any) {
            toast.error(error.message || "Failed to save permission template");
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async (template: PermissionTemplate) => {
        if (!(await confirmDelete("permissionTemplate", template.id, { title: `Delete ${template.name}?`, confirmLabel: "Delete template" }, "Give them another template, or none, first. What this template hides would show to them again.", `${template.name} can't be deleted yet`))) return;
        try {
            await apiFetch(`/permission-templates/${template.id}`, { method: "DELETE" });
            toast.success("Permission template deleted");
            loadData();
        } catch (error: any) {
            toast.error(error.message || "Failed to delete permission template");
        }
    };

    return (
        <div className="min-w-0">
            <PanelHeader embedded={embedded} title="Permission templates" description="Add finer rules on top of a role: actions per module, which fields are visible or read-only, and access by opportunity or activity type." actions={<Button onClick={openCreate}><Plus className="size-4" />Create template</Button>} />
            {loading ? <TableSkeleton rows={3} columns={5} hasToolbar={false} /> : loadError ? <ErrorState variant="inline" description={loadError} onRetry={loadData} /> : templates.length === 0 ? (
                <EmptyState icon={<ShieldCheck />} title="No permission templates yet" description="A template hides fields or limits actions for the roles and sales groups that use it." action={<Button variant="outline" onClick={openCreate}><Plus className="size-4" />Create template</Button>} />
            ) : (
                <div className="overflow-hidden rounded-xl border bg-card">
                    <Table exportName="Permission templates" data-phone-cards>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Template</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead>Actions allowed</TableHead>
                                <TableHead>Fields limited</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {templates.map((template) => {
                                const actionCount = Object.values(template.permissions.actions ?? {}).reduce((count, actions) => count + Object.values(actions).filter((enabled) => enabled === true).length, 0);
                                const fieldCount = Object.values(template.permissions.fieldPermissions ?? {}).reduce((count, fields) => count + Object.values(fields).filter((value) => value !== "editable").length, 0);
                                return (
                                    <TableRow key={template.id} className="cursor-pointer" onClick={() => openEdit(template)}>
                                        <TableCell className="max-w-[26rem] whitespace-normal">
                                            <button type="button" className="break-words rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={(event) => { event.stopPropagation(); openEdit(template); }}>{template.name}</button>
                                            {template.description ? <p className="line-clamp-1 text-xs text-muted-foreground" title={template.description}>{template.description}</p> : null}
                                        </TableCell>
                                        <TableCell data-label="Status"><StatusBadge tone={template.isActive ? "success" : "neutral"} label={template.isActive ? "Active" : "Inactive"} /></TableCell>
                                        <TableCell data-label="Actions allowed">{actionCount}</TableCell>
                                        <TableCell data-label="Fields limited">{fieldCount}</TableCell>
                                        <TableCell className="text-right" onClick={(event) => event.stopPropagation()}>
                                            <div className="flex justify-end gap-1">
                                                <Button aria-label={`Edit ${template.name}`} variant="ghost" size="icon-sm" onClick={() => openEdit(template)}><Pencil className="size-4" /></Button>
                                                <Button aria-label={`Delete ${template.name}`} variant="ghost" size="icon-sm" className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => handleDelete(template)}><Trash2 className="size-4" /></Button>
                                            </div>
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                </div>
            )}

            <StandardDialog
                open={dialogOpen}
                onClose={() => setDialogOpen(false)}
                title={editing ? "Edit permission template" : "Create permission template"}
                subtitle="Choose a module or type, then set what people can do there and which fields they see."
                maxWidth="md"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setDialogOpen(false)} disabled={saving}>Cancel</Button>
                        <Button onClick={handleSave} isLoading={saving} disabled={saving}>Save template</Button>
                    </>
                }
            >
                <UnsavedGuard dirty={differs({ name, description, isActive, permissions }, opened)} pending={saving} />
                <div className="space-y-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-2">
                            <div className="space-y-1.5">
                                <Label htmlFor="pt-name">Template name</Label>
                                <Input id="pt-name" value={name} onChange={(e) => setName(e.target.value)} />
                            </div>
                            <div className="flex items-center gap-2">
                                <Switch id="pt-active" checked={isActive} onCheckedChange={setIsActive} />
                                <Label htmlFor="pt-active">Active</Label>
                            </div>
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor="pt-description">Description</Label>
                            <Textarea
                                id="pt-description"
                                value={description}
                                onChange={(e) => setDescription(e.target.value)}
                                rows={3}
                            />
                        </div>
                    </div>

                    <div className="min-w-0 rounded-lg border">
                        <div className="flex flex-wrap items-end gap-x-6 gap-y-3 border-b bg-muted/40 p-3">
                            <div className="w-full space-y-1.5 sm:w-64">
                                <Label htmlFor="permission-scope">Module or type</Label>
                                <Select value={activeScope?.key ?? selectedScope} onValueChange={(value) => { setSelectedScope(value); setFieldSearch(""); }}>
                                    <SelectTrigger id="permission-scope" className="w-full bg-card"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        {scopes.map((scope) => (
                                            <SelectItem key={scope.key} value={scope.key}>{scope.key === "lead" ? scope.label : `${scope.label} (${scope.subtitle.toLowerCase()})`}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                            {activeScope && (
                                <div role="group" aria-labelledby="pt-actions-heading" className="min-w-0 space-y-1.5">
                                    <p id="pt-actions-heading" className="text-sm font-medium">Actions allowed</p>
                                    <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2">
                                        {actionsOf(activeScope.key).map((action) => (
                                            <label key={action.key} className="flex items-center gap-1.5 text-sm">
                                                <Switch
                                                    size="sm"
                                                    checked={Boolean(permissions.actions?.[activeScope.key]?.[action.key])}
                                                    onCheckedChange={(checked) => setAction(activeScope.key, action.key, checked)}
                                                />
                                                {action.label}
                                            </label>
                                        ))}
                                    </div>
                                </div>
                            )}
                        </div>

                        {activeScope && (
                            <div className="min-w-0 space-y-2 p-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <p id="pt-fields-heading" className="text-sm font-medium">
                                        Fields
                                        <span className="ml-2 font-normal text-muted-foreground">
                                            {restrictedCount === 0 ? "All editable" : `${restrictedCount} of ${activeScope.fields.length} restricted`}
                                        </span>
                                    </p>
                                    <Input
                                        type="search"
                                        aria-label="Search fields"
                                        placeholder="Search fields"
                                        className="w-full sm:w-56"
                                        value={fieldSearch}
                                        onChange={(e) => setFieldSearch(e.target.value)}
                                    />
                                </div>
                                <p id="pt-fields-help" className="text-xs text-muted-foreground">{TEMPLATE_FIELD_RULES_HELP}</p>
                                {visibleFields.length === 0 ? (
                                    <p className="py-2 text-sm text-muted-foreground">{fieldQuery ? "No fields match that search." : "There are no fields of your own for applications yet. Add them in Settings › Objects & fields."}</p>
                                ) : (
                                    <div role="group" aria-labelledby="pt-fields-heading" aria-describedby="pt-fields-help" className="grid gap-x-6 md:grid-cols-2">
                                        {visibleFields.map((field) => {
                                            const value = permissions.fieldPermissions?.[activeScope.key]?.[field.key] ?? "editable";
                                            return (
                                                <div key={field.key} className="flex min-w-0 items-center justify-between gap-2 border-b py-1">
                                                    <p className="min-w-0 truncate text-sm" title={field.label}>
                                                        {field.label}
                                                        {field.type && <span className="ml-1.5 text-xs text-muted-foreground">{humanizeEnum(field.type)}</span>}
                                                    </p>
                                                    <div role="radiogroup" aria-label={`Access to ${field.label}`} className="inline-flex shrink-0 overflow-hidden rounded-md border">
                                                        {FIELD_ACCESS.map((access, index) => (
                                                            <button
                                                                key={access}
                                                                type="button"
                                                                role="radio"
                                                                aria-checked={value === access}
                                                                tabIndex={value === access ? 0 : -1}
                                                                onClick={() => setFieldAccess(activeScope.key, field.key, access)}
                                                                onKeyDown={(event) => moveRadio(event, index, FIELD_ACCESS.length, (next) => setFieldAccess(activeScope.key, field.key, FIELD_ACCESS[next]))}
                                                                className={cn(
                                                                    "px-2 py-0.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                                                    value === access
                                                                        ? "bg-primary text-primary-foreground"
                                                                        : "bg-transparent hover:bg-accent"
                                                                )}
                                                            >
                                                                {accessLabel(access)}
                                                            </button>
                                                        ))}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            </StandardDialog>
        </div>
    );
}
