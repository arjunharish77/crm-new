"use client";

import { useShortcutLabel } from "@/lib/keyboard-shortcuts";
import { withArticle } from "@/lib/display/article";
import { BuilderWorkspace } from "@/components/layout/builder-workspace";
import { useEffect, useMemo, useRef, useState } from "react";
import {
    DndContext,
    DragOverlay,
    useSensor,
    useSensors,
    PointerSensor,
    DragStartEvent,
    DragEndEvent,
    useDraggable,
    useDroppable,
    closestCenter
} from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy, arrayMove, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { formPatternProblem } from "@/lib/forms/form-schema";
import { formFieldTarget } from "@/lib/forms/form-answers";
import { formDependentChoices, formNoChoicesWarning, formParentValuesWithoutChoices } from "@/lib/forms/dependent-choices";
import { moveFieldInSection } from "@/lib/forms/field-order";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { leadStatusOptionLabel, leadStatusOptions } from "@/lib/lead-status-options";
import {
    Type as TextFieldsIcon,
    AlignLeft as NotesIcon,
    Hash as NumbersIcon,
    Mail as EmailIcon,
    Phone as PhoneIcon,
    Calendar as EventIcon,
    List as ListIcon,
    CheckSquare as CheckBoxIcon,
    CircleDot as RadioButtonCheckedIcon,
    EyeOff as VisibilityOffIcon,
    Code as CodeIcon,
    Save as SaveIcon,
    GripVertical as DragIndicatorIcon,
    Trash2 as DeleteIcon,
    Plus as AddIcon,
    Palette as ColorLensIcon,
    Settings as SettingsIcon,
    SlidersHorizontal as TuneIcon,
    X as CloseIcon,
    ArrowUp as ArrowUpIcon,
    ArrowDown as ArrowDownIcon,
    Columns2 as WidthIcon,
    History,
    Rocket,
} from "lucide-react";
import { useConfirm } from "@/components/common/dialogs-provider";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ErrorState } from "@/components/common/error-state";
import { Badge } from "@/components/ui/badge";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { nanoid } from "nanoid";

import { EmbedCodeDialog } from "./EmbedCodeDialog";
import { EntryRulesSettings } from "./entry-rules-settings";
import { StyleEditor } from "./style-editor";
import { ConditionalLogicBuilder } from "./logic-builder";
import { useFeature } from "@/components/auth/feature-gate";
import { safeFormRedirectUrl } from "@/lib/forms/redirect-url";
import { isFormModuleEnabled } from "@/lib/forms/module-entitlements";
import { pickableTypes } from "@/lib/type-choices";

// --- Types ---
// Options normally used to be plain strings (the same string served as both the stored
// value and the displayed label -- fine for enum-like values such as LOW/MEDIUM/HIGH).
// The Opportunity Type selector needs an opaque id as the value and a real name as the
// label, so options can now also be {value, label} pairs. Existing string-array options
// keep working as-is; normalizeOptions() below is the single place that reads either shape.
type FieldOption = string | { value: string; label: string };

interface FormField {
    id: string;
    type: string;
    label: string;
    placeholder?: string;
    required: boolean;
    options?: FieldOption[]; // for select, radio, checkbox
    sourceModule?: 'lead' | 'opportunity' | 'activity' | 'task';
    mapping?: string;
    tabId?: string;
    sectionId?: string;
    opportunityTypeId?: string;
    activityTypeId?: string;
    defaultValue?: string;
    helpText?: string;
    width?: 1 | 2;
    validation?: {
        min?: number;
        max?: number;
        pattern?: string;
        patternMessage?: string;
    };
    logic?: {
        action: 'SHOW' | 'HIDE';
        fieldId: string;
        operator?: 'equals' | 'not_equals' | 'contains' | 'gt' | 'lt';
        value: string;
    };
}

interface EditorProps {
    initialForm: any;
    onSaved?: (form: any) => void;
}

// Builder state for a form record. Also used to rebase on a newer saved version (see rebase
// effect below), so it must stay a pure function of the record.
function settingsFromForm(form: any) {
    return {
        isActive: form.isActive,
        successMessage: form.config?.successMessage || "Thank you for your submission!",
        redirectUrl: form.config?.redirectUrl || "",
        submitButtonText: form.config?.submitButtonText || "Submit",
        spamProtection: form.config?.spamProtection !== false, // Default true
        rateLimit: form.config?.rateLimit || 10,
        // Only there once somebody chose them, so that older forms show no change.
        hourlyLimit: form.config?.hourlyLimit as number | null | undefined,
        codeCheck: form.config?.codeCheck as unknown,
        duplicateAction: form.config?.duplicateAction || "CREATE",
        progressiveProfiling: form.config?.progressiveProfiling || false,
        theme: form.config?.theme || "default",
        customCss: form.config?.customCss || "",
        layoutColumns: form.config?.layoutColumns || 2,
        useMultiStep: form.config?.useMultiStep || false,
        tabsPlacement: form.config?.tabsPlacement || "TOP",
        showSectionNames: form.config?.showSectionNames !== false,
        tabs: form.config?.tabs?.length ? form.config.tabs : [{ id: "tab_1", label: "Tab 1", order: 0 }],
        sections: form.config?.sections?.length ? form.config.sections : [{ id: "section_1", tabId: form.config?.tabs?.[0]?.id || "tab_1", label: "Section 1", order: 0 }],
        placements: form.config?.placements || [],
        placementRules: form.config?.placementRules || [],
        visibilityMode: form.config?.visibilityMode || "ALL",
        visibleUserIds: form.config?.visibleUserIds || [],
        visibleTeamIds: form.config?.visibleTeamIds || [],
        visibleSalesGroupIds: form.config?.visibleSalesGroupIds || [],
    };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// Save model (decision 29): the editor works on the draft when there is one, and the public form
// only changes on Publish. These settings aren't drafted -- they apply at once, as before: on/off
// and where and to whom the form appears inside the CRM.
const LIVE_SETTING_KEYS = ["isActive", "placements", "placementRules", "visibilityMode", "visibleUserIds", "visibleTeamIds", "visibleSalesGroupIds"];
function editorStateFromForm(form: any): { fields: FormField[]; settings: ReturnType<typeof settingsFromForm> } {
    const draft = form?.draft;
    const merged = draft ? { ...form, config: { ...(form.config ?? {}), ...(draft.config ?? {}) } } : form;
    return { fields: ((draft ? draft.fields : form?.config?.fields) || []) as FormField[], settings: settingsFromForm(merged) };
}
const formSaveKey = (form: any) => `${form?.updatedAt ?? ""}|${form?.draftUpdatedAt ?? ""}|${form?.publishedVersion ?? ""}`;

// What Publish changes, compared with the published form.
function summarizeFormChanges(published: any, fields: FormField[], settings: Record<string, unknown>): string[] {
    const publishedFields: FormField[] = published?.config?.fields || [];
    if (!published?.publishedVersion) return [`First version: ${fields.length} field${fields.length === 1 ? "" : "s"}`];
    const before = new Map(publishedFields.map((field) => [field.id, field]));
    const after = new Map(fields.map((field) => [field.id, field]));
    const added = fields.filter((field) => !before.has(field.id)).map((field) => field.label);
    const removed = publishedFields.filter((field) => !after.has(field.id)).map((field) => field.label);
    const changed = fields.filter((field) => before.has(field.id) && !same(field, before.get(field.id))).map((field) => field.label);
    const items: string[] = [];
    if (added.length) items.push(`Added ${added.length === 1 ? "a field" : `${added.length} fields`}: ${added.join(", ")}`);
    if (removed.length) items.push(`Removed ${removed.length === 1 ? "a field" : `${removed.length} fields`}: ${removed.join(", ")}`);
    if (changed.length) items.push(`Changed ${changed.length === 1 ? "a field" : `${changed.length} fields`}: ${changed.join(", ")}`);
    const publishedSettings = settingsFromForm(published) as Record<string, unknown>;
    const settingNames = Object.keys(settings).filter((key) => !LIVE_SETTING_KEYS.includes(key) && !same(settings[key], publishedSettings[key]));
    if (settingNames.length) items.push(`Settings changed: ${settingNames.map((key) => key.replace(/([A-Z])/g, " $1").toLowerCase()).join(", ")}`);
    return items.length ? items : ["No changes from the published form"];
}

const FIELD_TYPES = [
    { type: 'TEXT', label: 'Short text', icon: TextFieldsIcon },
    { type: 'TEXTAREA', label: 'Long text', icon: NotesIcon },
    { type: 'NUMBER', label: 'Number', icon: NumbersIcon },
    { type: 'EMAIL', label: 'Email', icon: EmailIcon },
    { type: 'PHONE', label: 'Phone', icon: PhoneIcon },
    { type: 'DATE', label: 'Date', icon: EventIcon },
    { type: 'SELECT', label: 'Dropdown', icon: ListIcon },
    { type: 'CHECKBOX', label: 'Checkboxes', icon: CheckBoxIcon },
    { type: 'RADIO', label: 'Radio buttons', icon: RadioButtonCheckedIcon },
    { type: 'HIDDEN', label: 'Hidden field', icon: VisibilityOffIcon },
];

const MODULE_FIELDS = {
    lead: [
        { key: "name", label: "Lead name", type: "TEXT" },
        { key: "email", label: "Email", type: "EMAIL" },
        { key: "phone", label: "Phone", type: "PHONE" },
        { key: "company", label: "Company", type: "TEXT" },
        { key: "source", label: "Source", type: "TEXT" },
        { key: "status", label: "Status", type: "SELECT" },
    ],
    opportunity: [
        { key: "title", label: "Opportunity title", type: "TEXT" },
        { key: "amount", label: "Amount", type: "NUMBER" },
        { key: "expectedCloseDate", label: "Expected close date", type: "DATE" },
        { key: "priority", label: "Priority", type: "SELECT", options: ["LOW", "MEDIUM", "HIGH", "URGENT"] },
    ],
    // No due date: what is still to do is a task (below). A form that already has one keeps it.
    activity: [
        { key: "outcome", label: "Activity outcome", type: "TEXT" },
        { key: "notes", label: "Activity notes", type: "TEXTAREA" },
    ],
    task: [
        { key: "title", label: "Task title", type: "TEXT" },
        { key: "description", label: "Task description", type: "TEXTAREA" },
        { key: "status", label: "Task status", type: "SELECT", options: ["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED"] },
        { key: "priority", label: "Task priority", type: "SELECT", options: ["LOW", "MEDIUM", "HIGH", "URGENT"] },
        { key: "dueAt", label: "Task due date", type: "DATE" },
        { key: "reminderAt", label: "Task reminder", type: "DATE" },
    ],
} as const;

type SourceModule = keyof typeof MODULE_FIELDS;

// The one real field that lets an end user pick which Opportunity Type to create --
// as opposed to `opportunityTypeId` on FormField, which is an authoring-time tag scoping
// a field to the builder canvas context it was dragged in under. Same name, different job.
const OPPORTUNITY_TYPE_FIELD_KEY = "opportunityTypeId";
const OPPORTUNITY_TYPE_MAPPING = "opportunity.opportunityTypeId";

// Sentinel for the builder's "which type am I currently editing fields for" context menu --
// fields added while this is selected get no opportunityTypeId tag at all, so they stay
// visible regardless of which type the end user later picks (a shared field like Amount).
const ALL_OPPORTUNITY_TYPES = "__all_types__";

function normalizeOptions(options: FieldOption[] | undefined): Array<{ value: string; label: string }> {
    if (!Array.isArray(options)) return [];
    return options.map((option) =>
        typeof option === "string" ? { value: option, label: option } : { value: String(option.value ?? ""), label: String(option.label ?? option.value ?? "") }
    );
}

function isOpportunityTypeField(field: Pick<FormField, "mapping"> | null | undefined) {
    return field?.mapping === OPPORTUNITY_TYPE_MAPPING;
}

// The lead-status question's options are the workspace's lead statuses, not free text.
function isLeadStatusField(field: Pick<FormField, "mapping"> | null | undefined) {
    return field?.mapping === "lead.status";
}

const CRM_PLACEMENTS = [
    { value: "LEAD_DETAIL", label: "Lead detail" },
    { value: "OPPORTUNITY_DETAIL", label: "Opportunity detail" },
    { value: "ACTIVITY_DETAIL", label: "Activity detail" },
    { value: "LEAD_CREATE", label: "Lead create" },
    { value: "OPPORTUNITY_CREATE", label: "Opportunity create" },
];

// Radix Select rejects an empty-string item value, so unmapped fields use this sentinel,
// translated back to "" at the state-update boundary.
const NO_MAPPING = "__none__";

function moduleLabel(module: SourceModule) {
    return module.charAt(0).toUpperCase() + module.slice(1);
}

// What each duplicate setting really does (writeFormSubmission in lib/repositories/forms-postgres.ts).
const DUPLICATE_MATCH_HELP = "Someone counts as already a lead when your workspace's duplicate rules for leads match (Settings, Duplicates). With no rules, it's the same email, or the same phone when no email is given.";
const DUPLICATE_ACTION_HELP: Record<string, string> = {
    CREATE: "A new lead is created even when this person is already a lead, and the submission is counted as a duplicate. If a duplicate rule is set to block duplicates, the existing lead is kept instead.",
    UPDATE: "The existing lead gets this form's name, company and custom-field answers, and a phone if it has none. Its status, source and existing phone never change. Anything else the form creates is linked to that lead, and the submission appears on its timeline.",
    SKIP: "The existing lead isn't changed. The submission is linked to it and appears on its timeline, and anything else the form creates (opportunity, activity, task) is still created on that lead.",
};

export function FormEditor({ initialForm, onSaved }: EditorProps) {
    const saveKeys = useShortcutLabel({ key: "s", meta: true });
    const confirm = useConfirm();
    const opportunityEnabled = useFeature("opportunityEnabled");
    const [activePanel, setActivePanel] = useState("canvas");
    const [fields, setFields] = useState<FormField[]>(() => editorStateFromForm(initialForm).fields);
    const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);
    const [activeDragItem, setActiveDragItem] = useState<any>(null);
    const [embedDialogOpen, setEmbedDialogOpen] = useState(false);
    const [activeTab, setActiveTab] = useState("field");
    const [fieldLibraryModule, setFieldLibraryModule] = useState<SourceModule>("lead");
    const [opportunityTypes, setOpportunityTypes] = useState<any[]>([]);
    const [activityTypes, setActivityTypes] = useState<any[]>([]);
    const [selectedOpportunityTypeId, setSelectedOpportunityTypeId] = useState<string>("");
    const [selectedActivityTypeId, setSelectedActivityTypeId] = useState<string>("");
    const [activeCanvasTabId, setActiveCanvasTabId] = useState<string>(initialForm.config?.tabs?.[0]?.id || "tab_1");
    const [moduleCustomFields, setModuleCustomFields] = useState<Record<SourceModule, any[]>>({ lead: [], opportunity: [], activity: [], task: [] });
    const [opportunityTypeCustomFields, setOpportunityTypeCustomFields] = useState<any[]>([]);
    const [activityTypeCustomFields, setActivityTypeCustomFields] = useState<any[]>([]);
    const [users, setUsers] = useState<any[]>([]);
    const [salesGroups, setSalesGroups] = useState<any[]>([]);
    const [saving, setSaving] = useState(false);

    // Form Settings State
    const [settings, setSettings] = useState(() => editorStateFromForm(initialForm).settings);
    const { statuses: leadStatuses } = useLeadStatuses();
    // Archived statuses this form's status question already offers stay visible, marked.
    const statusOptions = useLeadStatusOptions(fields);
    // What the server has for this form, as of the last load or save. Saving sends only what
    // differs from it, and a newer saved version (for example from the CRM placement tab) is
    // taken in for every part you haven't changed here (UI/UX plan B5).
    const baseline = useRef({ ...editorStateFromForm(initialForm), key: formSaveKey(initialForm) });

    useEffect(() => {
        Promise.all([
            apiFetch("/opportunity-types").catch(() => []),
            apiFetch("/activity-types").catch(() => []),
            apiFetch("/users").catch(() => []),
            apiFetch("/sales-groups").catch(() => []),
            apiFetch("/custom-fields?objectType=LEAD").catch(() => []),
            apiFetch("/custom-fields?objectType=OPPORTUNITY").catch(() => []),
            apiFetch("/custom-fields?objectType=ACTIVITY").catch(() => []),
        ]).then(([oppTypes, actTypes, userList, groupList, leadFields, oppFields, actFields]) => {
            const opportunities = Array.isArray(oppTypes) ? oppTypes : [];
            // A form can't create activities of system types (calls, sent messages, voice bots).
            const activities = (Array.isArray(actTypes) ? actTypes : []).filter((type: any) => !type.isSystem);
            setOpportunityTypes(opportunities);
            setActivityTypes(activities);
            setUsers(Array.isArray(userList) ? userList : []);
            setSalesGroups(Array.isArray(groupList) ? groupList : []);
            setModuleCustomFields({
                lead: Array.isArray(leadFields) ? leadFields : [],
                opportunity: Array.isArray(oppFields) ? oppFields : [],
                activity: Array.isArray(actFields) ? actFields : [],
                // Tasks have no custom fields; the library offers their standard fields only.
                task: [],
            });
            setSelectedOpportunityTypeId((current) => current || opportunities[0]?.id || "");
            setSelectedActivityTypeId((current) => current || activities[0]?.id || "");
        });
    }, []);

    useEffect(() => {
        if (!selectedOpportunityTypeId || selectedOpportunityTypeId === ALL_OPPORTUNITY_TYPES) {
            setOpportunityTypeCustomFields([]);
            return;
        }

        let live = true;
        apiFetch(`/type-custom-fields/by-type/OPPORTUNITY_TYPE/${selectedOpportunityTypeId}`)
            .then((fields) => { if (live) setOpportunityTypeCustomFields(Array.isArray(fields) ? fields : []); })
            .catch(() => { if (live) setOpportunityTypeCustomFields([]); });
        return () => { live = false; };
    }, [selectedOpportunityTypeId]);

    useEffect(() => {
        if (!selectedActivityTypeId) {
            setActivityTypeCustomFields([]);
            return;
        }

        let live = true;
        apiFetch(`/type-custom-fields/by-type/ACTIVITY_TYPE/${selectedActivityTypeId}`)
            .then((fields) => { if (live) setActivityTypeCustomFields(Array.isArray(fields) ? fields : []); })
            .catch(() => { if (live) setActivityTypeCustomFields([]); });
        return () => { live = false; };
    }, [selectedActivityTypeId]);

    const customFieldOptions = (field: any) => {
        const options = field.fieldConfig?.options ?? field.metadata?.options ?? field.options ?? [];
        return Array.isArray(options) ? options.map(String) : [];
    };

    const customFieldToModuleField = (field: any) => ({
        key: String(field.fieldKey ?? field.key ?? ""),
        label: String(field.fieldLabel ?? field.label ?? field.fieldKey ?? field.key ?? "Custom Field"),
        type: String(field.fieldType ?? field.type ?? "TEXT"),
        options: customFieldOptions(field),
    });

    const fieldsForModule = (module: SourceModule) => {
        const typeFields = module === "opportunity" ? opportunityTypeCustomFields : module === "activity" ? activityTypeCustomFields : [];
        // The real, end-user-facing Opportunity Type selector -- options come from the
        // tenant's actual OpportunityType rows (id as value, name as label), not a static
        // MODULE_FIELDS entry, since it needs live state.
        const opportunityTypeSelector = module === "opportunity" ? [{
            key: OPPORTUNITY_TYPE_FIELD_KEY,
            label: "Opportunity type",
            type: "SELECT",
            options: pickableTypes(opportunityTypes).map((type) => ({ value: type.id, label: type.name })),
        }] : [];
        const seen = new Set<string>();
        return [
            ...opportunityTypeSelector,
            ...MODULE_FIELDS[module].map((field: any) => (module === "lead" && field.key === "status" ? { ...field, options: statusOptions } : field)),
            ...moduleCustomFields[module].filter((field) => field.isActive !== false).map(customFieldToModuleField),
            ...typeFields.filter((field) => field.isActive !== false).map(customFieldToModuleField),
        ].filter((field) => {
            if (!field.key || seen.has(field.key)) return false;
            seen.add(field.key);
            return true;
        });
    };

    const moduleFields = useMemo(() => {
        return fieldsForModule(fieldLibraryModule);
    }, [fieldLibraryModule, moduleCustomFields, opportunityTypeCustomFields, activityTypeCustomFields, statusOptions]);

    const usedFieldKeys = useMemo(() => {
        return new Set(
            fields
                .filter((field) => field.mapping)
                .map((field) => `${field.mapping}|${field.opportunityTypeId || ""}|${field.activityTypeId || ""}`)
        );
    }, [fields]);

    const isModuleFieldAlreadyUsed = (sourceModule: SourceModule, key: string) => {
        // The Opportunity Type selector itself is never tagged with a type (it can't be --
        // that would make its own visibility circular), and neither is any field added while
        // "All types" is the active builder context, so both resolve to the empty scope.
        const opportunityScope = key === OPPORTUNITY_TYPE_FIELD_KEY || selectedOpportunityTypeId === ALL_OPPORTUNITY_TYPES
            ? ""
            : selectedOpportunityTypeId;
        const scopeId = sourceModule === "opportunity" ? opportunityScope : sourceModule === "activity" ? selectedActivityTypeId : "";
        return usedFieldKeys.has(`${sourceModule}.${key}|${sourceModule === "opportunity" ? scopeId : ""}|${sourceModule === "activity" ? scopeId : ""}`);
    };

    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

    const handleDragStart = (event: DragStartEvent) => {
        const { active } = event;
        setActiveDragItem(active.data.current);
    };

    const addLibraryField = (tool: any) => {
        // Dropped generic tool onto canvas
        if (tool.isTool) {
            const type = tool.type;
            const newField: FormField = {
                id: nanoid(),
                type,
                label: `New ${type.toLowerCase()}`,
                required: false,
                sourceModule: "lead",
                tabId: activeCanvasTabId,
                sectionId: settings.sections.find((section: any) => section.tabId === activeCanvasTabId)?.id || "section_1",
                options: ['SELECT', 'CHECKBOX', 'RADIO'].includes(type) ? ['Option 1', 'Option 2'] : undefined,
            };
            setFields([...fields, newField]);
            setSelectedFieldId(newField.id);
            setActivePanel("inspector");
            setActiveTab("field"); // Switch to field tab to edit immediately
            return;
        }

        if (tool.isModuleField) {
            if (isModuleFieldAlreadyUsed(tool.sourceModule, tool.key)) {
                toast.error("This module field is already on the form");
                return;
            }
            const isOpportunityTypeSelector = tool.sourceModule === "opportunity" && tool.key === OPPORTUNITY_TYPE_FIELD_KEY;
            // The selector itself never gets tagged (it can't be scoped to the type it selects),
            // and nothing gets tagged while "All types" is the active builder context.
            const opportunityTypeTag = tool.sourceModule === "opportunity" && !isOpportunityTypeSelector && selectedOpportunityTypeId !== ALL_OPPORTUNITY_TYPES
                ? selectedOpportunityTypeId
                : undefined;
            const newField: FormField = {
                id: nanoid(),
                type: tool.type,
                label: tool.label,
                required: isOpportunityTypeSelector ? true : false,
                sourceModule: tool.sourceModule,
                mapping: `${tool.sourceModule}.${tool.key}`,
                tabId: activeCanvasTabId,
                sectionId: settings.sections.find((section: any) => section.tabId === activeCanvasTabId)?.id || "section_1",
                opportunityTypeId: opportunityTypeTag,
                activityTypeId: tool.sourceModule === "activity" ? selectedActivityTypeId : undefined,
                options: tool.options,
            };
            setFields([...fields, newField]);
            setSelectedFieldId(newField.id);
            setActivePanel("inspector");
            setActiveTab("field");
            return;
        }

    };

    const handleDragEnd = (event: DragEndEvent) => {
        const { active, over } = event;
        setActiveDragItem(null);

        if (!over) return;

        if ((active.data.current?.isTool || active.data.current?.isModuleField) && over.id === 'canvas-droppable') {
            addLibraryField(active.data.current);
            return;
        }

        // Reordering
        if (active.id !== over.id) {
            setFields((items) => {
                const oldIndex = items.findIndex((item) => item.id === active.id);
                const newIndex = items.findIndex((item) => item.id === over.id);
                return arrayMove(items, oldIndex, newIndex);
            });
        }
    };

    // Take in a newer saved version of the form for everything not changed locally.
    useEffect(() => {
        const base = baseline.current;
        if (!initialForm?.updatedAt || formSaveKey(initialForm) === base.key) return;
        const { fields: nextFields, settings: nextSettings } = editorStateFromForm(initialForm);
        setFields((current) => (same(current, base.fields) ? nextFields : current));
        setSettings((current) => {
            const merged: any = { ...current };
            for (const key of Object.keys(nextSettings) as Array<keyof typeof nextSettings>) {
                if (same(current[key], (base.settings as any)[key])) merged[key] = nextSettings[key];
            }
            return merged;
        });
        baseline.current = { fields: nextFields, settings: nextSettings, key: formSaveKey(initialForm) };
    }, [initialForm]);

    // Saves what changed: on/off, placement and visibility settings straight to the form; fields
    // and content settings to the draft (the public form doesn't change until Publish).
    const [saveState, setSaveState] = useState<"idle" | "pending" | "saving" | "saved" | "error">("idle");
    const handleSave = async ({ quiet = false }: { quiet?: boolean } = {}): Promise<boolean> => {
        if (saving) return false;
        const base = baseline.current;
        const changedSettings = Object.fromEntries(
            Object.entries(settings).filter(([key, value]) => !same(value, (base.settings as any)[key])),
        );
        const liveChanges = Object.fromEntries(Object.entries(changedSettings).filter(([key]) => LIVE_SETTING_KEYS.includes(key)));
        const contentChanged = !same(fields, base.fields) || Object.keys(changedSettings).some((key) => !LIVE_SETTING_KEYS.includes(key));
        if (!Object.keys(liveChanges).length && !contentChanged) {
            if (!quiet) toast.success("No changes to save");
            setSaveState("saved");
            return true;
        }
        setSaving(true);
        setSaveState("saving");
        const savingFields = fields;
        const savingSettings = settings;
        try {
            let saved: any = null;
            if (Object.keys(liveChanges).length) {
                const payload: Record<string, unknown> = { config: liveChanges, expectedUpdatedAt: initialForm.updatedAt ?? null };
                if ("isActive" in liveChanges) payload.isActive = settings.isActive;
                saved = await apiFetch<any>(`/forms/${initialForm.id}`, { method: "PATCH", body: JSON.stringify(payload) });
            }
            if (contentChanged) {
                const content = Object.fromEntries(Object.entries(savingSettings).filter(([key]) => !LIVE_SETTING_KEYS.includes(key)));
                saved = await apiFetch<any>(`/forms/${initialForm.id}`, { method: "PATCH", body: JSON.stringify({ draft: { fields: savingFields, config: content } }) });
            }
            // What was just saved is now the baseline, so the rebase effect keeps local values.
            baseline.current = { fields: savingFields, settings: savingSettings, key: formSaveKey(saved) };
            setSaveState("saved");
            if (!quiet) toast.success(contentChanged ? "Draft saved" : "Saved");
            onSaved?.(saved);
            return true;
        } catch (error: any) {
            setSaveState("error");
            toast.error(error?.message || "Your changes couldn't be saved");
            return false;
        } finally {
            setSaving(false);
        }
    };

    // Autosave 2s after the last change.
    const saveRef = useRef(handleSave);
    useEffect(() => { saveRef.current = handleSave; });
    useEffect(() => {
        const base = baseline.current;
        if (same(fields, base.fields) && same(settings, base.settings)) return;
        setSaveState("pending");
        const timer = window.setTimeout(() => { saveRef.current({ quiet: true }); }, 2000);
        return () => window.clearTimeout(timer);
    }, [fields, settings]);
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "s") {
                event.preventDefault();
                saveRef.current();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);
    useEffect(() => {
        if (saveState !== "pending" && saveState !== "saving") return;
        const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [saveState]);

    const publishedVersion = Number(initialForm.publishedVersion ?? 0);
    const hasDraft = !!initialForm.draft;
    const resetTo = (form: any) => {
        const next = editorStateFromForm(form);
        baseline.current = { ...next, key: formSaveKey(form) };
        setFields(next.fields);
        setSettings(next.settings);
        setSaveState("saved");
        onSaved?.(form);
    };

    const [publishOpen, setPublishOpen] = useState(false);
    const [publishNotes, setPublishNotes] = useState("");
    const [publishing, setPublishing] = useState(false);
    const openPublish = async () => {
        if (!fields.length) {
            toast.error("Add at least one field before publishing");
            return;
        }
        if (!(await handleSave({ quiet: true }))) return;
        setPublishNotes("");
        setPublishOpen(true);
    };
    const publish = async () => {
        setPublishing(true);
        try {
            const result = await apiFetch<any>(`/forms/${initialForm.id}/publish`, { method: "POST", body: JSON.stringify({ notes: publishNotes }) });
            resetTo(result);
            setPublishOpen(false);
            toast.success(`Published version ${result.publishedVersion}`, { description: result.isActive ? "The public form shows it now." : "Turn the form on to accept responses." });
        } catch (error: any) {
            toast.error(error?.message || "The form couldn't be published");
        } finally {
            setPublishing(false);
        }
    };
    const discardDraft = async () => {
        const ok = await confirm({ title: "Discard unpublished changes?", description: `The editor goes back to version ${publishedVersion}, which is what the public form shows.`, confirmLabel: "Discard changes", destructive: true });
        if (!ok) return;
        try {
            resetTo(await apiFetch<any>(`/forms/${initialForm.id}/draft`, { method: "DELETE" }));
            toast.success("Changes discarded");
        } catch (error: any) {
            toast.error(error?.message || "The changes couldn't be discarded");
        }
    };
    const [versionsOpen, setVersionsOpen] = useState(false);
    const [versions, setVersions] = useState<any[] | null>(null);
    const [versionsError, setVersionsError] = useState(false);
    const openVersions = async () => {
        setVersionsOpen(true);
        setVersions(null);
        setVersionsError(false);
        try {
            const data = await apiFetch<any[]>(`/forms/${initialForm.id}/versions`);
            setVersions(Array.isArray(data) ? data : []);
        } catch {
            setVersionsError(true);
        }
    };
    const restoreVersion = async (version: number) => {
        if (hasDraft && !(await confirm({ title: `Restore version ${version} as the draft?`, description: "It replaces your unpublished changes. The public form doesn't change until you publish.", confirmLabel: "Restore as draft", destructive: true }))) return;
        try {
            resetTo(await apiFetch<any>(`/forms/${initialForm.id}/versions/${version}/restore`, { method: "POST" }));
            setVersionsOpen(false);
            toast.success(`Version ${version} is now the draft`, { description: "Publish it to make it public." });
        } catch (error: any) {
            toast.error(error?.message || "The version couldn't be restored");
        }
    };

    const updateField = (id: string, updates: Partial<FormField>) => {
        if (updates.mapping) {
            const current = fields.find((field) => field.id === id);
            const nextOpportunityTypeId = updates.opportunityTypeId ?? current?.opportunityTypeId ?? "";
            const nextActivityTypeId = updates.activityTypeId ?? current?.activityTypeId ?? "";
            const duplicate = fields.some((field) =>
                field.id !== id &&
                field.mapping === updates.mapping &&
                (field.opportunityTypeId || "") === nextOpportunityTypeId &&
                (field.activityTypeId || "") === nextActivityTypeId
            );

            if (duplicate) {
                toast.error("This module field is already on the form");
                return;
            }
        }
        setFields(fields.map(f => f.id === id ? { ...f, ...updates } : f));
    };

    const removeField = (id: string) => {
        setFields(fields.filter(f => f.id !== id));
        if (selectedFieldId === id) setSelectedFieldId(null);
    };

    // The keyboard and touch way to reorder: one place up or down within its own section.
    const moveField = (id: string, direction: -1 | 1) => setFields((items) => moveFieldInSection(items, settings.tabs, settings.sections, id, direction));

    const toggleFieldWidth = (id: string) => {
        setFields(fields.map((field) => field.id === id ? { ...field, width: field.width === 2 ? 1 : 2 } : field));
    };

    const addTab = () => {
        const tab = { id: `tab_${nanoid(6)}`, label: `Tab ${settings.tabs.length + 1}`, order: settings.tabs.length };
        const section = { id: `section_${nanoid(6)}`, tabId: tab.id, label: "Section 1", order: 0 };
        setSettings({ ...settings, tabs: [...settings.tabs, tab], sections: [...settings.sections, section] });
        setActiveCanvasTabId(tab.id);
    };

    const addSection = () => {
        const tabSections = settings.sections.filter((section: any) => section.tabId === activeCanvasTabId);
        const section = { id: `section_${nanoid(6)}`, tabId: activeCanvasTabId, label: `Section ${tabSections.length + 1}`, order: tabSections.length };
        setSettings({ ...settings, sections: [...settings.sections, section] });
    };

    const updateTabLabel = (id: string, label: string) => {
        setSettings({ ...settings, tabs: settings.tabs.map((tab: any) => tab.id === id ? { ...tab, label } : tab) });
    };

    const updateTabLogic = (id: string, logic: FormField["logic"] | undefined) => {
        setSettings({ ...settings, tabs: settings.tabs.map((tab: any) => tab.id === id ? { ...tab, logic } : tab) });
    };

    const removeTab = (id: string) => {
        if (settings.tabs.length <= 1) {
            toast.error("At least one tab is required");
            return;
        }
        const nextTabs = settings.tabs.filter((tab: any) => tab.id !== id);
        const removedSectionIds = settings.sections.filter((section: any) => section.tabId === id).map((section: any) => section.id);
        setSettings({
            ...settings,
            tabs: nextTabs,
            sections: settings.sections.filter((section: any) => section.tabId !== id),
        });
        setFields(fields.filter((field) => field.tabId !== id && !removedSectionIds.includes(field.sectionId || "")));
        if (activeCanvasTabId === id) setActiveCanvasTabId(nextTabs[0]?.id || "tab_1");
        if (selectedFieldId && fields.find((field) => field.id === selectedFieldId)?.tabId === id) setSelectedFieldId(null);
    };

    const updateSectionLabel = (id: string, label: string) => {
        setSettings({ ...settings, sections: settings.sections.map((section: any) => section.id === id ? { ...section, label } : section) });
    };

    const updateSectionLogic = (id: string, logic: FormField["logic"] | undefined) => {
        setSettings({ ...settings, sections: settings.sections.map((section: any) => section.id === id ? { ...section, logic } : section) });
    };

    const removeSection = (id: string) => {
        const section = settings.sections.find((item: any) => item.id === id);
        const siblingCount = settings.sections.filter((item: any) => item.tabId === section?.tabId).length;
        if (siblingCount <= 1) {
            toast.error("Each tab needs at least one section");
            return;
        }
        setSettings({ ...settings, sections: settings.sections.filter((item: any) => item.id !== id) });
        setFields(fields.filter((field) => field.sectionId !== id));
        if (selectedFieldId && fields.find((field) => field.id === selectedFieldId)?.sectionId === id) setSelectedFieldId(null);
    };

    const placementRuleFor = (placement: string) => {
        const existing = settings.placementRules.find((rule: any) => rule.placement === placement);
        return existing || {
            id: `placement_${nanoid(6)}`,
            placement,
            enabled: settings.placements.includes(placement),
            label: CRM_PLACEMENTS.find((item) => item.value === placement)?.label || "Open form",
            order: settings.placementRules.length,
            visibilityMode: "INHERIT",
            visibleUserIds: [],
            visibleSalesGroupIds: [],
            visibleTeamIds: [],
            conditionLogic: "AND",
            conditions: [],
        };
    };

    const updatePlacementRule = (placement: string, patch: Record<string, any>) => {
        const current = placementRuleFor(placement);
        const nextRule = { ...current, ...patch };
        const nextRules = settings.placementRules.some((rule: any) => rule.placement === placement)
            ? settings.placementRules.map((rule: any) => rule.placement === placement ? nextRule : rule)
            : [...settings.placementRules, nextRule];
        const nextPlacements = nextRule.enabled
            ? [...new Set([...settings.placements, placement])]
            : settings.placements.filter((item: string) => item !== placement);
        setSettings({ ...settings, placementRules: nextRules, placements: nextPlacements });
    };

    const updatePlacementCondition = (placement: string, index: number, patch: Record<string, any>) => {
        const current = placementRuleFor(placement);
        const conditions = Array.isArray(current.conditions) ? [...current.conditions] : [];
        conditions[index] = { ...(conditions[index] ?? {}), ...patch };
        updatePlacementRule(placement, { conditions });
    };

    const addPlacementCondition = (placement: string) => {
        const current = placementRuleFor(placement);
        const conditions = Array.isArray(current.conditions) ? current.conditions : [];
        updatePlacementRule(placement, { conditions: [...conditions, { field: "", operator: "equals", value: "" }] });
    };

    const removePlacementCondition = (placement: string, index: number) => {
        const current = placementRuleFor(placement);
        const conditions = Array.isArray(current.conditions) ? current.conditions.filter((_: any, itemIndex: number) => itemIndex !== index) : [];
        updatePlacementRule(placement, { conditions });
    };

    const selectedField = fields.find(f => f.id === selectedFieldId);
    // A dropdown whose choices depend on another field (Settings, Data, Objects & fields): one line
    // on what the published form does with it. Null for every other question.
    const dependentChoicesHint = (field: FormField | undefined) => {
        if (!field || !["SELECT", "DROPDOWN", "PICKLIST", "RADIO"].includes(String(field.type ?? "").toUpperCase())) return null;
        const target = formFieldTarget(field);
        if (!target || (target.module !== "lead" && target.module !== "opportunity")) return null;
        const definitions = [...moduleCustomFields[target.module], ...(target.module === "opportunity" ? opportunityTypeCustomFields : [])];
        const dependsOn = definitions.find((definition: any) => String(definition.fieldKey ?? definition.key ?? "") === target.key)?.dependsOn;
        if (!dependsOn?.parentKey) return null;
        const parent = fields.find((other) => {
            const otherTarget = other.id === field.id ? null : formFieldTarget(other);
            return otherTarget?.module === target.module && otherTarget.key === dependsOn.parentKey;
        });
        return parent
            ? `On the published form this question offers only the choices that belong to the answer to “${parent.label}”, and it is cleared when that answer changes.`
            : `These choices depend on ${dependsOn.parentLabel}. Add ${dependsOn.parentLabel} to this form and people will see only the choices that belong to their answer. Without it every choice is offered.`;
    };
    const selectedFieldDependentHint = dependentChoicesHint(selectedField);
    // A parent answer this form lists for which the question has no choice at all: people who choose
    // it are not asked the question, even when it is compulsory (owner, 26 Dec 2026). Null otherwise.
    const noChoicesWarning = (field: FormField | undefined) => {
        const target = field ? formFieldTarget(field) : null;
        if (!field || !target || (target.module !== "lead" && target.module !== "opportunity")) return null;
        const definitions = [...moduleCustomFields[target.module], ...(target.module === "opportunity" ? opportunityTypeCustomFields : [])].map((definition: any) => ({
            ...customFieldToModuleField(definition),
            dependsOn: definition.dependsOn ?? null,
        }));
        const dependency = formDependentChoices(fields as any[], { [target.module]: definitions })[field.id];
        return formNoChoicesWarning(formParentValuesWithoutChoices(field as any, dependency));
    };
    const selectedFieldNoChoicesWarning = selectedFieldDependentHint ? noChoicesWarning(selectedField) : null;

    return (
        <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd} collisionDetection={closestCenter}>
            <BuilderWorkspace activePanel={activePanel} onPanelChange={setActivePanel} panels={[{ id: "library", label: "Fields" }, { id: "canvas", label: "Canvas" }, { id: "inspector", label: "Properties" }]} actions={
                <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground" aria-live="polite">
                        {saveState === "saving" ? "Saving…"
                            : saveState === "pending" ? "Unsaved changes"
                            : saveState === "error" ? `Couldn't save · ${saveKeys} to retry`
                            : publishedVersion === 0 ? "Draft · not published yet"
                            : hasDraft ? `Draft saved · version ${publishedVersion} is public`
                            : `Version ${publishedVersion} is public`}
                    </span>
                    {publishedVersion > 0 ? <Button size="sm" variant="ghost" onClick={openVersions}><History className="size-4" />Versions</Button> : null}
                    {hasDraft && publishedVersion > 0 ? <Button size="sm" variant="ghost" onClick={discardDraft}>Discard changes</Button> : null}
                    <Button size="sm" variant="outline" onClick={() => handleSave()} isLoading={saving} title={`Save the draft (${saveKeys})`}><SaveIcon className="size-4" />Save draft</Button>
                    <Button size="sm" onClick={openPublish} isLoading={publishing} disabled={publishedVersion > 0 && !hasDraft && saveState !== "pending"}><Rocket className="size-4" />Publish</Button>
                </div>
            }>
                {/* Left Sidebar: Tools */}
                <div className="builder-panel builder-library border-r bg-background" data-active={activePanel === "library"}>
                    <div className="border-b p-3.5">
                        <p className="text-xs font-semibold text-muted-foreground">
                            Field library
                        </p>
                        <p className="text-xs text-muted-foreground">
                            Select a field to add it, or drag it into the canvas
                        </p>
                    </div>
                    <div className="space-y-2 px-3 pt-3">
                        <div className="space-y-1.5">
                            <Label className="text-xs">Source module</Label>
                            <Select value={fieldLibraryModule} onValueChange={(value) => setFieldLibraryModule(value as SourceModule)}>
                                <SelectTrigger aria-label="Source module" size="sm" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="lead">Lead</SelectItem>
                                    {isFormModuleEnabled("opportunity", { opportunityEnabled }) && (
                                        <SelectItem value="opportunity">Opportunity</SelectItem>
                                    )}
                                    <SelectItem value="activity">Activity</SelectItem>
                                    <SelectItem value="task">Task</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                        {fieldLibraryModule === "opportunity" && (
                            <div className="space-y-1.5">
                                <Label className="text-xs">Opportunity type</Label>
                                <Select value={selectedOpportunityTypeId} onValueChange={(value) => setSelectedOpportunityTypeId(value)}>
                                    <SelectTrigger aria-label="Opportunity type" size="sm" className="w-full">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={ALL_OPPORTUNITY_TYPES}>All types</SelectItem>
                                        {opportunityTypes.map((type) => (
                                            <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        )}
                        {fieldLibraryModule === "activity" && (
                            <div className="space-y-1.5">
                                <Label className="text-xs">Activity type</Label>
                                <Select value={selectedActivityTypeId} onValueChange={(value) => setSelectedActivityTypeId(value)}>
                                    <SelectTrigger aria-label="Activity type" size="sm" className="w-full">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {activityTypes.map((type) => (
                                            <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        )}
                    </div>
                    <div className="flex-1 overflow-y-auto p-3">
                        <p className="mb-2 block text-xs font-bold text-muted-foreground">
                            {moduleLabel(fieldLibraryModule)} Fields
                        </p>
                        {moduleFields.map((field) => (
                            <DraggableModuleField
                                key={`${fieldLibraryModule}.${field.key}`}
                                sourceModule={fieldLibraryModule}
                                field={field}
                                disabled={isModuleFieldAlreadyUsed(fieldLibraryModule, field.key)}
                                onAdd={() => addLibraryField({ ...field, sourceModule: fieldLibraryModule, isModuleField: true })}
                            />
                        ))}
                        <Separator className="my-3" />
                        <p className="mb-2 block text-xs font-bold text-muted-foreground">
                            Special fields
                        </p>
                        {FIELD_TYPES.map(t => (
                            <DraggableTool key={t.type} type={t.type} label={t.label} icon={t.icon} onAdd={() => addLibraryField({ ...t, isTool: true })} />
                        ))}
                    </div>
                </div>

                {/* Center: Canvas */}
                <div className="builder-panel builder-canvas items-center gap-4 overflow-y-auto bg-primary/[0.02] p-4" data-active={activePanel === "canvas"}>
                    {/* Toolbar */}
                    <div className="flex w-full max-w-[800px] flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-3 shadow-[0_4px_20px_rgba(0,0,0,0.05)]">
                        <div>
                            <p className="text-xs font-semibold text-muted-foreground">
                                Canvas preview
                            </p>
                            <h2 className="text-[1.1rem] font-bold">{initialForm.name}</h2>
                            {initialForm.description && <p className="text-xs text-muted-foreground">{initialForm.description}</p>}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button variant="outline" size="sm" onClick={addTab}>
                                <AddIcon className="size-4" />
                                Tab
                            </Button>
                            <Button variant="outline" size="sm" onClick={addSection}>
                                <AddIcon className="size-4" />
                                Section
                            </Button>
                            <Button variant="outline" size="sm" onClick={() => setEmbedDialogOpen(true)}>
                                <CodeIcon className="size-4" />
                                Embed
                            </Button>

                        </div>
                    </div>

                    {/* Canvas Area */}
                    <DroppableCanvas
                        fields={fields}
                        selectedId={selectedFieldId}
                        onSelect={(id: string) => { setSelectedFieldId(id); setActivePanel("inspector"); }}
                        columns={settings.layoutColumns}
                        tabs={settings.tabs}
                        sections={settings.sections}
                        activeTabId={activeCanvasTabId}
                        onTabChange={setActiveCanvasTabId}
                        showSectionNames={settings.showSectionNames}
                        onRemoveField={removeField}
                        onMoveField={moveField}
                        onToggleFieldWidth={toggleFieldWidth}
                        onRemoveTab={removeTab}
                        onRemoveSection={removeSection}
                    />
                </div>

                {/* Right Sidebar: Properties */}
                <div className="builder-panel builder-inspector border-l" data-active={activePanel === "inspector"}>
                    <div>
                        <div className="px-4 pt-3">
                            <p className="text-xs font-semibold text-muted-foreground">
                                Inspector
                            </p>
                        </div>
                        <Tabs value={activeTab} onValueChange={setActiveTab}>
                            <TabsList aria-label="Inspector" className="px-1">
                                <TabsTrigger value="field">
                                    <TuneIcon aria-hidden />
                                    Field
                                </TabsTrigger>
                                <TabsTrigger value="design">
                                    <ColorLensIcon aria-hidden />
                                    Design
                                </TabsTrigger>
                                <TabsTrigger value="settings">
                                    <SettingsIcon aria-hidden />
                                    Settings
                                </TabsTrigger>
                            </TabsList>
                        </Tabs>
                    </div>

                    <div className="flex-1 overflow-y-auto p-4">
                        {activeTab === "field" && (
                            selectedField ? (
                                <div className="space-y-4">
                                    <div>
                                        <p className="mb-2 text-sm font-semibold">Basic properties</p>
                                        <div className="space-y-3">
                                            <div className="space-y-1.5">
                                                <Label htmlFor="field-editor-label-input">Label</Label>
                                                <Input
                                                    id="field-editor-label-input"
                                                    value={selectedField.label}
                                                    onChange={e => updateField(selectedField.id, { label: e.target.value })}
                                                />
                                            </div>
                                            <div className="space-y-1.5">
                                                <Label>Tab</Label>
                                                <Select
                                                    value={selectedField.tabId || settings.tabs[0]?.id || "tab_1"}
                                                    onValueChange={value => {
                                                        const tabId = value;
                                                        const sectionId = settings.sections.find((section: any) => section.tabId === tabId)?.id;
                                                        updateField(selectedField.id, { tabId, sectionId });
                                                    }}
                                                >
                                                    <SelectTrigger aria-label="Tab" className="w-full">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        {settings.tabs.map((tab: any) => (
                                                            <SelectItem key={tab.id} value={tab.id}>{tab.label}</SelectItem>
                                                        ))}
                                                    </SelectContent>
                                                </Select>
                                            </div>
                                            <div className="space-y-1.5">
                                                <Label>Section</Label>
                                                <Select
                                                    value={selectedField.sectionId || ""}
                                                    onValueChange={value => updateField(selectedField.id, { sectionId: value })}
                                                >
                                                    <SelectTrigger aria-label="Section" className="w-full">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        {settings.sections.filter((section: any) => section.tabId === (selectedField.tabId || settings.tabs[0]?.id)).map((section: any) => (
                                                            <SelectItem key={section.id} value={section.id}>{section.label}</SelectItem>
                                                        ))}
                                                    </SelectContent>
                                                </Select>
                                            </div>
                                            {selectedField.type !== 'HIDDEN' && selectedField.type !== 'CHECKBOX' && (
                                                <div className="space-y-1.5">
                                                    <Label htmlFor="field-editor-placeholder-input">Placeholder</Label>
                                                    <Input
                                                        id="field-editor-placeholder-input"
                                                        value={selectedField.placeholder || ''}
                                                        onChange={e => updateField(selectedField.id, { placeholder: e.target.value })}
                                                    />
                                                </div>
                                            )}
                                            <div className="space-y-1.5">
                                                <Label htmlFor="field-editor-help-text-input">Help text</Label>
                                                <Input
                                                    id="field-editor-help-text-input"
                                                    value={selectedField.helpText || ''}
                                                    onChange={e => updateField(selectedField.id, { helpText: e.target.value })}
                                                />
                                                <p className="text-xs text-muted-foreground">Displayed below the input field</p>
                                            </div>
                                            {selectedField.type !== 'HIDDEN' && (
                                                <label className="flex items-center gap-2 text-sm font-medium">
                                                    <Switch
                                                        checked={selectedField.required}
                                                        onCheckedChange={checked => updateField(selectedField.id, { required: checked })}
                                                    />
                                                    Required field
                                                </label>
                                            )}
                                        </div>
                                    </div>

                                    {['SELECT', 'CHECKBOX', 'RADIO'].includes(selectedField.type) && !isOpportunityTypeField(selectedField) && !isLeadStatusField(selectedField) && (
                                        <div>
                                            <p className="mb-2 text-sm font-semibold">Options</p>
                                            <div className="space-y-1.5">
                                                <Label htmlFor="field-editor-options-input">Options (comma separated)</Label>
                                                <Textarea
                                                    id="field-editor-options-input"
                                                    rows={3}
                                                    value={normalizeOptions(selectedField.options).map(option => option.label).join(', ')}
                                                    onChange={e => updateField(selectedField.id, {
                                                        options: e.target.value.split(',').map(s => s.trim()).filter((option) => option.length > 0)
                                                    })}
                                                />
                                            </div>
                                        </div>
                                    )}
                                    {['SELECT', 'CHECKBOX', 'RADIO'].includes(selectedField.type) && isLeadStatusField(selectedField) && (
                                        <div>
                                            <p className="mb-2 text-sm font-semibold">Options</p>
                                            <p className="text-xs text-muted-foreground">
                                                This question offers your workspace&apos;s lead statuses (Settings, Lead statuses).
                                            </p>
                                            <ul className="mt-2 space-y-0.5 text-sm">
                                                {normalizeOptions(selectedField.options).map((option) => (
                                                    <li key={option.value} className="break-words">{leadStatusOptionLabel(leadStatuses, option.value)}</li>
                                                ))}
                                            </ul>
                                            <Button type="button" size="sm" variant="outline" className="mt-2" onClick={() => updateField(selectedField.id, { options: leadStatusOptions(leadStatuses) })}>
                                                Use the current statuses
                                            </Button>
                                        </div>
                                    )}
                                    {['SELECT', 'CHECKBOX', 'RADIO'].includes(selectedField.type) && isOpportunityTypeField(selectedField) && (
                                        <div>
                                            <p className="mb-2 text-sm font-semibold">Options</p>
                                            <p className="text-xs text-muted-foreground">
                                                Options are derived automatically from this tenant&apos;s Opportunity Types.
                                            </p>
                                        </div>
                                    )}
                                    {selectedFieldDependentHint ? (
                                        <div>
                                            <p className="mb-2 text-sm font-semibold">Dependent choices</p>
                                            <p className="text-xs text-muted-foreground">{selectedFieldDependentHint}</p>
                                            {selectedFieldNoChoicesWarning ? <p className="mt-1.5 text-xs text-destructive">{selectedFieldNoChoicesWarning}</p> : null}
                                        </div>
                                    ) : null}

                                    <Separator />

                                    <div>
                                        <p className="mb-2 text-sm font-semibold">Data mapping</p>
                                        <div className="space-y-3">
                                            <div className="space-y-1.5">
                                                <Label>Source module</Label>
                                                <Select
                                                    value={selectedField.sourceModule || "lead"}
                                                    onValueChange={value => {
                                                        const sourceModule = value as SourceModule;
                                                        const fieldKey = selectedField.mapping?.split(".").pop() || "";
                                                        // The selector field itself never gets tagged with a type, and
                                                        // nothing gets tagged while "All types" is the active context.
                                                        const isSelector = sourceModule === "opportunity" && fieldKey === OPPORTUNITY_TYPE_FIELD_KEY;
                                                        const opportunityTypeTag = sourceModule === "opportunity" && !isSelector && selectedOpportunityTypeId !== ALL_OPPORTUNITY_TYPES
                                                            ? selectedOpportunityTypeId
                                                            : undefined;
                                                        updateField(selectedField.id, {
                                                            sourceModule,
                                                            mapping: fieldKey ? `${sourceModule}.${fieldKey}` : "",
                                                            opportunityTypeId: opportunityTypeTag,
                                                            activityTypeId: sourceModule === "activity" ? selectedActivityTypeId : undefined,
                                                        });
                                                    }}
                                                >
                                                    <SelectTrigger aria-label="Source module" className="w-full">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="lead">Lead</SelectItem>
                                                        {(isFormModuleEnabled("opportunity", { opportunityEnabled }) || selectedField.sourceModule === "opportunity") && (
                                                            <SelectItem value="opportunity">Opportunity</SelectItem>
                                                        )}
                                                        <SelectItem value="activity">Activity</SelectItem>
                                                        <SelectItem value="task">Task</SelectItem>
                                                    </SelectContent>
                                                </Select>
                                            </div>
                                            <div className="space-y-1.5">
                                                <Label>Module field</Label>
                                                <Select
                                                    value={selectedField.mapping || NO_MAPPING}
                                                    onValueChange={value => updateField(selectedField.id, { mapping: value === NO_MAPPING ? "" : value })}
                                                >
                                                    <SelectTrigger aria-label="Module field" className="w-full">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value={NO_MAPPING}>
                                                            <em>None (store submission only)</em>
                                                        </SelectItem>
                                                        {selectedField.mapping === "activity.dueAt" ? <SelectItem value="activity.dueAt">Due date</SelectItem> : null}
                                                        {fieldsForModule((selectedField.sourceModule || "lead") as SourceModule).map((field) => (
                                                            <SelectItem
                                                                key={field.key}
                                                                value={`${selectedField.sourceModule || "lead"}.${field.key}`}
                                                            >
                                                                {field.label}
                                                            </SelectItem>
                                                        ))}
                                                    </SelectContent>
                                                </Select>
                                                {selectedField.mapping === "opportunity.amount" && selectedField.type !== "NUMBER" && (
                                                    <p className="text-xs text-destructive">
                                                        Amount expects a numeric value. {withArticle(selectedField.type.toLowerCase()).replace(/^a/, "A")} field lets visitors
                                                        enter text (e.g. &quot;1,00,000&quot;) that will fail to save as an Opportunity amount.
                                                        Change this field&apos;s type to Number.
                                                    </p>
                                                )}
                                            </div>
                                            <div className="space-y-1.5">
                                                <Label htmlFor="field-editor-default-value-input">Default value</Label>
                                                <Input
                                                    id="field-editor-default-value-input"
                                                    value={selectedField.defaultValue || ''}
                                                    onChange={e => updateField(selectedField.id, { defaultValue: e.target.value })}
                                                />
                                            </div>
                                        </div>
                                    </div>

                                    <Separator />

                                    <div>
                                        <p className="mb-2 text-sm font-semibold">Validation</p>
                                        <div className="flex gap-2">
                                            <div className="flex-1 space-y-1.5">
                                                <Label htmlFor="field-editor-min-input">Min</Label>
                                                <Input
                                                    id="field-editor-min-input"
                                                    type="number"
                                                    value={selectedField.validation?.min ?? ''}
                                                    onChange={e => updateField(selectedField.id, {
                                                        validation: { ...selectedField.validation, min: e.target.value ? parseInt(e.target.value) : undefined }
                                                    })}
                                                />
                                            </div>
                                            <div className="flex-1 space-y-1.5">
                                                <Label htmlFor="field-editor-max-input">Max</Label>
                                                <Input
                                                    id="field-editor-max-input"
                                                    type="number"
                                                    value={selectedField.validation?.max ?? ''}
                                                    onChange={e => updateField(selectedField.id, {
                                                        validation: { ...selectedField.validation, max: e.target.value ? parseInt(e.target.value) : undefined }
                                                    })}
                                                />
                                            </div>
                                        </div>
                                        <p className="mt-1.5 text-xs text-muted-foreground">For a number: the lowest and highest value accepted. For text: the fewest and most characters.</p>
                                        <div className="mt-3 space-y-1.5">
                                            <Label htmlFor="field-editor-pattern-input">Pattern (optional)</Label>
                                            <Input
                                                id="field-editor-pattern-input"
                                                aria-describedby="field-editor-pattern-help"
                                                maxLength={200}
                                                value={selectedField.validation?.pattern ?? ''}
                                                onChange={e => updateField(selectedField.id, {
                                                    validation: { ...selectedField.validation, pattern: e.target.value }
                                                })}
                                            />
                                            <p id="field-editor-pattern-help" className="text-xs text-muted-foreground">
                                                The whole answer must match this regular expression, for example [A-Z]{"{5}"}[0-9]{"{4}"}[A-Z] for a PAN. Up to 200 characters. Patterns that could make checking slow (a repeated group that repeats inside, look-arounds, back-references) can&apos;t be used. Answers to this question are limited to 200 characters.
                                            </p>
                                            {formPatternProblem(selectedField.validation?.pattern) ? (
                                                <p className="text-xs text-destructive" role="alert">{formPatternProblem(selectedField.validation?.pattern)} The form can&apos;t be published with this pattern.</p>
                                            ) : null}
                                        </div>
                                        <div className="mt-3 space-y-1.5">
                                            <Label htmlFor="field-editor-pattern-message-input">Message when the answer doesn&apos;t match (optional)</Label>
                                            <Input
                                                id="field-editor-pattern-message-input"
                                                maxLength={150}
                                                placeholder={`Check the format of ${selectedField.label || 'this answer'}.`}
                                                value={selectedField.validation?.patternMessage ?? ''}
                                                onChange={e => updateField(selectedField.id, {
                                                    validation: { ...selectedField.validation, patternMessage: e.target.value }
                                                })}
                                            />
                                        </div>
                                    </div>

                                    <Separator />

                                    <div>
                                        <p className="mb-2 text-sm font-semibold">Conditional logic</p>
                                        <ConditionalLogicBuilder
                                            fields={fields}
                                            currentFieldId={selectedField.id}
                                            value={selectedField.logic as any}
                                            onChange={(rule) => updateField(selectedField.id, { logic: rule })}
                                        />
                                    </div>

                                    <Separator />

                                    <Button
                                        variant="outline"
                                        className="w-full text-destructive hover:bg-destructive/10 hover:text-destructive"
                                        onClick={() => removeField(selectedField.id)}
                                    >
                                        <DeleteIcon className="size-4" />
                                        Remove field
                                    </Button>
                                </div>
                            ) : (
                                <div className="py-10 text-center opacity-50">
                                    <p className="text-sm">Select a field on the canvas to edit its properties.</p>
                                </div>
                            )
                        )}

                        {activeTab === "design" && (
                            <StyleEditor
                                values={{ theme: settings.theme, customCss: settings.customCss }}
                                onChange={(vals) => setSettings({ ...settings, ...vals })}
                            />
                        )}

                        {activeTab === "settings" && (
                            <div className="space-y-4">
                                <div className="space-y-1.5">
                                    <Label htmlFor="settings-submit-button-text-input">Submit button text</Label>
                                    <Input
                                        id="settings-submit-button-text-input"
                                        value={settings.submitButtonText}
                                        onChange={e => setSettings({ ...settings, submitButtonText: e.target.value })}
                                    />
                                </div>
                                <div className="space-y-1.5">
                                    <Label>Form layout</Label>
                                    <Select
                                        value={String(settings.layoutColumns)}
                                        onValueChange={value => setSettings({ ...settings, layoutColumns: Number(value) })}
                                    >
                                        <SelectTrigger aria-label="Form layout" className="w-full">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="1">Single column</SelectItem>
                                            <SelectItem value="2">Two columns</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <label className="flex items-center gap-2 text-sm font-medium">
                                    <Switch
                                        checked={settings.useMultiStep}
                                        onCheckedChange={checked => setSettings({ ...settings, useMultiStep: checked })}
                                    />
                                    Use as multi-step form
                                </label>
                                <label className="flex items-center gap-2 text-sm font-medium">
                                    <Switch
                                        checked={settings.showSectionNames}
                                        onCheckedChange={checked => setSettings({ ...settings, showSectionNames: checked })}
                                    />
                                    Show section names
                                </label>
                                <div className="space-y-1.5">
                                    <Label>Tabs placement</Label>
                                    <Select value={settings.tabsPlacement} onValueChange={value => setSettings({ ...settings, tabsPlacement: value })}>
                                        <SelectTrigger aria-label="Tabs placement" className="w-full">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="TOP">Top</SelectItem>
                                            <SelectItem value="LEFT">Left</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div>
                                    <p className="mb-2 text-sm font-semibold">Tabs</p>
                                    <div className="space-y-3">
                                        {settings.tabs.map((tab: any, index: number) => (
                                            <div key={tab.id} className="space-y-2 rounded-lg border p-2">
                                                <div className="flex items-center gap-2">
                                                    <Input
                                                        aria-label={`Tab ${index + 1}`}
                                                        value={tab.label}
                                                        onChange={e => updateTabLabel(tab.id, e.target.value)}
                                                    />
                                                    <Button
                                                        variant="ghost"
                                                        size="icon-sm"
                                                        aria-label={`Remove tab ${tab.label}`}
                                                        onClick={() => removeTab(tab.id)}
                                                        disabled={settings.tabs.length <= 1}
                                                    >
                                                        <CloseIcon className="size-4" />
                                                    </Button>
                                                </div>
                                                <ConditionalLogicBuilder
                                                    fields={fields}
                                                    currentFieldId=""
                                                    subjectLabel="tab"
                                                    value={tab.logic}
                                                    onChange={(rule) => updateTabLogic(tab.id, rule)}
                                                />
                                            </div>
                                        ))}
                                    </div>
                                </div>
                                <div>
                                    <p className="mb-2 text-sm font-semibold">Sections</p>
                                    <div className="space-y-3">
                                        {settings.sections.map((section: any, index: number) => (
                                            <div key={section.id} className="space-y-2 rounded-lg border p-2">
                                                <div className="flex items-center gap-2">
                                                    <Input
                                                        aria-label={`Section ${index + 1}`}
                                                        value={section.label}
                                                        onChange={e => updateSectionLabel(section.id, e.target.value)}
                                                    />
                                                    <Button
                                                        variant="ghost"
                                                        size="icon-sm"
                                                        aria-label={`Remove section ${section.label}`}
                                                        onClick={() => removeSection(section.id)}
                                                        disabled={settings.sections.filter((item: any) => item.tabId === section.tabId).length <= 1}
                                                    >
                                                        <CloseIcon className="size-4" />
                                                    </Button>
                                                </div>
                                                <ConditionalLogicBuilder
                                                    fields={fields}
                                                    currentFieldId=""
                                                    subjectLabel="section"
                                                    value={section.logic}
                                                    onChange={(rule) => updateSectionLogic(section.id, rule)}
                                                />
                                            </div>
                                        ))}
                                    </div>
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="settings-success-message-input">Success message</Label>
                                    <Textarea
                                        id="settings-success-message-input"
                                        rows={2}
                                        value={settings.successMessage}
                                        onChange={e => setSettings({ ...settings, successMessage: e.target.value })}
                                    />
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="settings-redirect-url-input">Redirect URL</Label>
                                    <Input
                                        id="settings-redirect-url-input"
                                        placeholder="https://"
                                        value={settings.redirectUrl}
                                        onChange={e => setSettings({ ...settings, redirectUrl: e.target.value })}
                                    />
                                    {settings.redirectUrl && !safeFormRedirectUrl(settings.redirectUrl) && (
                                        <p className="text-xs text-destructive">Use a full address starting with https:// — the form can&apos;t be published with this one.</p>
                                    )}
                                </div>
                                <Separator />

                                <div>
                                    <p className="mb-2 text-sm font-semibold">Security & limits</p>
                                    <label className="flex items-center gap-2 text-sm font-medium">
                                        <Switch
                                            checked={settings.spamProtection}
                                            onCheckedChange={checked => setSettings({ ...settings, spamProtection: checked })}
                                        />
                                        Spam protection
                                    </label>
                                    <p className="mt-1 text-xs text-muted-foreground">Quietly drops automated sign-ups using a hidden trap field.</p>
                                    <div className="mt-3 space-y-1.5">
                                        <Label htmlFor="settings-rate-limit-input">Rate limit per visitor (submissions per hour)</Label>
                                        <Input
                                            id="settings-rate-limit-input"
                                            type="number"
                                            value={settings.rateLimit}
                                            onChange={e => setSettings({ ...settings, rateLimit: parseInt(e.target.value) || 10 })}
                                        />
                                    </div>
                                    <EntryRulesSettings layout={{ fields: fields as any[], tabs: settings.tabs, sections: settings.sections }} codeCheck={settings.codeCheck} hourlyLimit={settings.hourlyLimit} onChange={(change) => setSettings((now) => ({ ...now, ...change }))} />
                                </div>

                                <div>
                                    <Label htmlFor="settings-duplicate-action" className="mb-2 block text-sm font-semibold">When the person is already a lead</Label>
                                    <Select value={settings.duplicateAction} onValueChange={value => setSettings({ ...settings, duplicateAction: value })}>
                                        <SelectTrigger id="settings-duplicate-action" className="w-full" aria-describedby="settings-duplicate-action-help">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="CREATE">Create a new lead</SelectItem>
                                            <SelectItem value="UPDATE">Update the existing lead</SelectItem>
                                            <SelectItem value="SKIP">Keep the existing lead as it is</SelectItem>
                                        </SelectContent>
                                    </Select>
                                    <p id="settings-duplicate-action-help" className="mt-1.5 text-xs text-muted-foreground">
                                        {DUPLICATE_ACTION_HELP[settings.duplicateAction] ?? DUPLICATE_ACTION_HELP.CREATE} {DUPLICATE_MATCH_HELP}
                                    </p>
                                </div>

                                <Separator />

                                <label className="flex items-center gap-2 text-sm font-medium" title={publishedVersion === 0 ? "Publish the form before turning it on" : undefined}>
                                    <Switch
                                        checked={settings.isActive}
                                        disabled={publishedVersion === 0}
                                        onCheckedChange={checked => setSettings({ ...settings, isActive: checked })}
                                    />
                                    Accepting responses
                                </label>
                            </div>
                        )}
                    </div>
                </div>
            </BuilderWorkspace>

            <DragOverlay>
                {activeDragItem ? (
                    <div className="flex w-[200px] cursor-grabbing items-center gap-3 rounded-lg border bg-card p-4 opacity-90 shadow-lg">
                        <DragIndicatorIcon className="size-4 text-muted-foreground" />
                        <p className="text-sm font-semibold">{activeDragItem.label}</p>
                    </div>
                ) : null}
            </DragOverlay>

            <StandardDialog
                open={publishOpen}
                onClose={() => setPublishOpen(false)}
                title={`Publish version ${publishedVersion + 1}?`}
                subtitle={settings.isActive ? "The public form changes straight away." : "It becomes what the public form shows once the form is on."}
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setPublishOpen(false)}>Cancel</Button>
                        <Button onClick={publish} isLoading={publishing}><Rocket className="size-4" />Publish</Button>
                    </>
                }
            >
                <div className="space-y-4">
                    <div>
                        <p className="mb-1.5 text-sm font-medium">What changes</p>
                        <ul className="list-disc space-y-1 pl-5 text-sm">
                            {summarizeFormChanges(initialForm, fields, settings as Record<string, unknown>).map((item) => <li key={item}>{item}</li>)}
                        </ul>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="form-publish-notes">Notes (optional)</Label>
                        <Textarea id="form-publish-notes" rows={2} value={publishNotes} onChange={(e) => setPublishNotes(e.target.value)} placeholder="What changed and why, for the version history" />
                    </div>
                </div>
            </StandardDialog>

            <StandardDialog open={versionsOpen} onClose={() => setVersionsOpen(false)} title="Versions" subtitle="Each publish is kept. Restore one as the draft, then publish it to make it public again." maxWidth="sm">
                {versionsError ? (
                    <ErrorState variant="inline" description="Versions couldn't be loaded." onRetry={openVersions} />
                ) : !versions ? (
                    <p role="status" className="text-sm text-muted-foreground">Loading versions…</p>
                ) : (
                    <ul className="divide-y rounded-lg border">
                        {versions.map((version) => (
                            <li key={version.version} className="flex flex-wrap items-center justify-between gap-3 p-3">
                                <div className="min-w-0 flex-1 basis-56">
                                    <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                                        Version {version.version}
                                        {version.version === publishedVersion ? <Badge tone="success">Public</Badge> : null}
                                    </p>
                                    <p className="text-xs text-muted-foreground">
                                        {formatWorkspaceDateTime(version.publishedAt)}{version.publishedByName ? ` · ${version.publishedByName}` : ""} · {version.fieldCount} field{version.fieldCount === 1 ? "" : "s"}
                                    </p>
                                    {version.notes ? <p className="mt-0.5 break-words text-xs">{version.notes}</p> : null}
                                </div>
                                {version.version !== publishedVersion ? <Button size="sm" variant="outline" onClick={() => restoreVersion(version.version)}>Restore as draft</Button> : null}
                            </li>
                        ))}
                    </ul>
                )}
            </StandardDialog>

            <EmbedCodeDialog
                open={embedDialogOpen}
                onOpenChange={setEmbedDialogOpen}
                formId={initialForm.id}
                formName={initialForm.name}
            />
        </DndContext>
    );
}

function DraggableTool({ type, label, icon: Icon, onAdd }: any) {
    const { attributes, listeners, setNodeRef } = useDraggable({
        id: `tool-${type}`,
        data: { type, label, isTool: true }
    });

    return (
        <button
            type="button"
            ref={setNodeRef}
            {...listeners}
            {...attributes}
            onClick={onAdd}
            className="mb-2 flex w-full cursor-grab items-center gap-2.5 rounded-xl border px-2.5 py-2 text-left transition-colors hover:border-primary hover:bg-primary/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-sm font-medium">{label}</span>
        </button>
    );
}

function DraggableModuleField({ sourceModule, field, disabled, onAdd }: any) {
    const { attributes, listeners, setNodeRef } = useDraggable({
        id: `module-${sourceModule}-${field.key}`,
        data: { ...field, sourceModule, isModuleField: true }
    });

    return (
        <button
            type="button"
            disabled={disabled}
            ref={setNodeRef}
            {...listeners}
            {...attributes}
            onClick={onAdd}
            className={cn(
                "mb-2 flex w-full cursor-grab items-center gap-2 rounded-lg border bg-card/70 px-2.5 py-2 text-left transition-colors hover:border-primary hover:bg-primary/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                disabled && "pointer-events-none opacity-45"
            )}
        >
            <DragIndicatorIcon className="size-4 shrink-0 text-muted-foreground" />
            <div>
                <p className="text-sm font-semibold">{field.label}</p>
                <p className="text-xs text-muted-foreground">{disabled ? "Already added" : moduleLabel(sourceModule)}</p>
            </div>
        </button>
    );
}

function DroppableCanvas({
    fields,
    selectedId,
    onSelect,
    columns = 2,
    tabs = [],
    sections = [],
    activeTabId,
    onTabChange,
    showSectionNames = true,
    onRemoveField,
    onMoveField,
    onToggleFieldWidth,
    onRemoveTab,
    onRemoveSection,
}: any) {
    const { setNodeRef } = useDroppable({
        id: 'canvas-droppable',
    });
    const activeTab = activeTabId || tabs[0]?.id || "tab_1";
    const activeSections = sections.filter((section: any) => section.tabId === activeTab);
    const visibleFields = fields.filter((field: any) => (field.tabId || tabs[0]?.id || "tab_1") === activeTab);

    return (
        <div
            ref={setNodeRef}
            className={cn(
                "mb-4 min-h-[280px] w-full max-w-[920px] flex-none rounded-xl border bg-card p-5 shadow-md transition-all",
                fields.length === 0 && "flex items-center justify-center border-dashed"
            )}
        >
            <SortableContext items={fields.map((f: any) => f.id)} strategy={verticalListSortingStrategy}>
                {fields.length === 0 ? (
                    <div className="text-center text-muted-foreground">
                        <AddIcon className="mx-auto mb-2 size-12 opacity-20" />
                        <p className="text-sm">Add a field from Fields, or drag one here on a wide screen</p>
                    </div>
                ) : (
                    <div>
                        <div className="mb-4 flex items-center gap-1 overflow-x-auto border-b">
                            {tabs.map((tab: any) => (
                                <div
                                    key={tab.id}
                                    className={cn(
                                        "flex items-center gap-1 border-b-2 py-2 pr-1 pl-2.5 text-sm whitespace-nowrap",
                                        activeTab === tab.id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
                                    )}
                                >
                                    <button type="button" onClick={() => onTabChange?.(tab.id)} className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                        {tab.label}
                                    </button>
                                    <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        className="size-[18px]"
                                        aria-label={`Remove tab ${tab.label}`}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            onRemoveTab?.(tab.id);
                                        }}
                                    >
                                        <CloseIcon className="size-3.5" />
                                    </Button>
                                </div>
                            ))}
                        </div>
                        {(activeSections.length ? activeSections : [{ id: "section_1", label: "Section 1" }]).map((section: any) => {
                            const sectionFields = visibleFields.filter((field: any) => (field.sectionId || activeSections[0]?.id || section.id) === section.id);
                            return (
                                <div key={section.id} className="relative mb-[18px]">
                                    {showSectionNames && (
                                        <div className="mb-[6px] flex items-center justify-between">
                                            <p className="text-sm font-semibold text-primary">
                                                {section.label}
                                            </p>
                                            <Button
                                                variant="ghost"
                                                size="icon-xs"
                                                className="size-6"
                                                aria-label={`Remove section ${section.label}`}
                                                onClick={() => onRemoveSection?.(section.id)}
                                            >
                                                <CloseIcon className="size-[15px]" />
                                            </Button>
                                        </div>
                                    )}
                                    <div
                                        className={cn(
                                            "grid min-h-16 gap-3",
                                            columns === 2 ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1",
                                            sectionFields.length === 0 && "rounded-lg border border-dashed p-3"
                                        )}
                                    >
                                        {sectionFields.length === 0 ? (
                                            <p className="text-xs text-muted-foreground">Drop fields into this section</p>
                                        ) : sectionFields.map((field: FormField, index: number) => (
                                            <SortableField
                                                key={field.id}
                                                field={field}
                                                columns={columns}
                                                isSelected={selectedId === field.id}
                                                onSelect={() => onSelect(field.id)}
                                                onRemove={() => onRemoveField?.(field.id)}
                                                onMoveUp={index > 0 ? () => onMoveField?.(field.id, -1) : undefined}
                                                onMoveDown={index < sectionFields.length - 1 ? () => onMoveField?.(field.id, 1) : undefined}
                                                onToggleWidth={() => onToggleFieldWidth?.(field.id)}
                                            />
                                        ))}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </SortableContext>
        </div>
    );
}

function SortableField({ field, columns, isSelected, onSelect, onRemove, onMoveUp, onMoveDown, onToggleWidth }: any) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: field.id });

    // Simple render of field based on type
    const renderInput = () => {
        switch (field.type) {
            case 'TEXTAREA':
                return <Textarea aria-label={field.label} rows={3} disabled placeholder={field.placeholder || "Long text answer"} className="resize-none text-sm" />;
            case 'SELECT':
                return (
                    <Select disabled>
                        <SelectTrigger aria-label={field.label} size="sm" className="w-full">
                            <SelectValue placeholder="Select…" />
                        </SelectTrigger>
                        <SelectContent />
                    </Select>
                );
            case 'CHECKBOX':
            case 'RADIO':
                return (
                    <div className="space-y-1">
                        {(field.options?.length ? normalizeOptions(field.options) : [{ value: "Option 1", label: "Option 1" }]).map((option, index: number) => (
                            <label key={index} className="flex items-center gap-2 text-sm">
                                <Switch size="sm" disabled />
                                {option.label}
                            </label>
                        ))}
                    </div>
                );
            case 'FILE':
                return (
                    <div className="rounded border border-dashed p-4 text-center text-sm text-muted-foreground">
                        File upload area
                    </div>
                );
            case 'HIDDEN':
                return (
                    <div className="flex items-center gap-2 rounded border border-dashed border-yellow-500 bg-yellow-500/10 p-2">
                        <VisibilityOffIcon className="size-4" />
                        <span className="text-xs">Hidden field: {field.mapping || 'Unmapped'}</span>
                    </div>
                );
            default:
                return <Input aria-label={field.label} disabled placeholder={field.placeholder || field.label} className="text-sm" />;
        }
    };

    const style = {
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
    };

    return (
        <div
            ref={setNodeRef}
            style={style}
            onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onSelect();
            }}
            className={cn(
                "group relative cursor-pointer rounded-xl border p-3 transition-all",
                columns === 2 && field.width === 2 && "col-span-full",
                isSelected
                    ? "border-primary bg-primary/5"
                    : "border-transparent hover:-translate-y-px hover:border-border hover:bg-accent/60 hover:shadow-sm"
            )}
        >
            <div className="mb-2 flex items-center justify-between gap-2 pr-28">
                {/* A real button, so a field can be chosen from the keyboard (UI/UX plan §5.13). */}
                <button
                    type="button"
                    aria-pressed={isSelected}
                    onClick={(event) => { event.stopPropagation(); onSelect(); }}
                    className="rounded-sm text-left text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                    {field.label} {field.required && <span className="text-destructive" aria-label="required">*</span>}
                </button>
                <div
                    {...attributes}
                    {...listeners}
                    // Mouse and touch only; the Move buttons do the same from the keyboard.
                    aria-hidden
                    tabIndex={-1}
                    title="Drag to reorder"
                    className="flex cursor-grab rounded-sm text-muted-foreground/60 hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                    <DragIndicatorIcon className="size-4" />
                </div>
            </div>

            <div
                className={cn(
                    "absolute top-1.5 right-1.5 flex gap-0.5 transition-opacity",
                    isSelected ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                )}
            >
                {([["up", onMoveUp, ArrowUpIcon], ["down", onMoveDown, ArrowDownIcon]] as const).map(([direction, move, Icon]) => (
                    <Button
                        key={direction}
                        variant="outline"
                        size="icon-xs"
                        className="size-6 bg-card"
                        aria-label={`Move ${field.label} ${direction}`}
                        title={`Move ${direction}`}
                        disabled={!move}
                        onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            move?.();
                        }}
                    >
                        <Icon className="size-[15px]" />
                    </Button>
                ))}
                {columns === 2 && (
                    <Button
                        variant="outline"
                        size="icon-xs"
                        className="size-6 bg-card"
                        aria-label={field.width === 2 ? `Make ${field.label} half width` : `Make ${field.label} full width`}
                        title={field.width === 2 ? "Half width" : "Full width"}
                        onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            onToggleWidth?.();
                        }}
                    >
                        <WidthIcon className="size-[15px]" />
                    </Button>
                )}
                <Button
                    variant="outline"
                    size="icon-xs"
                    className="size-6 bg-card"
                    aria-label={`Remove ${field.label}`}
                    title="Remove field"
                    onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        onRemove?.();
                    }}
                >
                    <CloseIcon className="size-[15px]" />
                </Button>
            </div>

            <div className="pointer-events-none">
                {renderInput()}
            </div>

            {isSelected && (
                <div className="absolute inset-y-0 left-[-2px] w-1 rounded-l-full bg-primary" />
            )}
        </div>
    );
}
