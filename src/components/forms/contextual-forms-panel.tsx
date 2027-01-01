"use client";

import { useEffect, useRef, useState, useMemo } from "react";
import {
    CheckCircle2 as CheckCircleIcon,
    ChevronDown as KeyboardArrowDownIcon,
    FileText as DescriptionIcon,
    Loader2,
} from "lucide-react";
import { apiFetch } from "@/lib/api";
import { loadAvailableForms } from "@/lib/available-forms-cache";
import { toast } from "sonner";
import { checkFormValues, formFieldKind, formVisibility, type FormLayout } from "@/lib/forms/form-schema";
import { describeFailure, formOnRecord, sendRecordPlan, wantsTime, withAnswer, type AlsoCreate, type LinkedRecords, type NotSaved, type RecordEdit } from "@/lib/forms/record-answers";
import { loadLinkedRecords, RECORD_PATHS } from "@/components/forms/linked-records";
import type { FormDependentChoices } from "@/lib/forms/dependent-choices";
import { DependentChoiceLines, DependentChoicesStatus, dependentHelpId, useDependentChoices } from "@/components/forms/use-dependent-choices";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { phoneCountry } from "@/lib/phone-client";
import { PhoneInput } from "@/components/common/phone-input";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useRecordAccess } from "@/hooks/use-record-access";
import { canUseModule } from "@/lib/module-access";
import { looseSource } from "@/lib/source-match";
import { storageGet, storageSet, storageRemove, userScopedKey } from "@/lib/storage";
import { useAuth } from "@/providers/auth-provider";

type ContextualFormsPanelProps = {
    placement: "LEAD_DETAIL" | "OPPORTUNITY_DETAIL" | "ACTIVITY_DETAIL" | "LEAD_CREATE" | "OPPORTUNITY_CREATE";
    context: {
        leadId?: string | null;
        opportunityId?: string | null;
        activityId?: string | null;
    };
    /** The page's record: decides which forms are offered here. (An activity's form also opens with it; a lead or opportunity is read again.) */
    entityData?: Record<string, any> | null;
    /** Callback after save so page can reload data */
    onSaved?: () => void;
    showEmpty?: boolean;
    /** Only show forms that have at least one field from EACH of these modules, e.g. ["lead", "opportunity"] */
    requireModules?: Array<"lead" | "opportunity" | "activity" | "task">;
    /** Overrides the trigger button's label (default "Forms") */
    triggerLabel?: string;
    /** When exactly one form qualifies, open it directly instead of showing a one-item dropdown */
    autoOpenSingle?: boolean;
};

function fieldModule(field: any): string {
    if (field?.sourceModule) return String(field.sourceModule).toLowerCase();
    const mapping = String(field?.mapping ?? "");
    return mapping.includes(".") ? mapping.split(".")[0].toLowerCase() : "";
}

function formHasModules(form: any, modules: string[]) {
    const fields = Array.isArray(form?.config?.fields) ? form.config.fields : [];
    return modules.every((module) => fields.some((field: any) => fieldModule(field) === module));
}

// Options are usually plain strings (the string serves as both value and label), but the
// Opportunity Type selector stores {value, label} pairs (a real id plus a human-readable name).
// This normalizes either shape to a common {value, label} form for rendering.
function normalizeOptions(options: Array<string | { value: string; label: string }> | undefined) {
    if (!Array.isArray(options)) return [];
    return options.map((option) =>
        typeof option === "string" ? { value: option, label: option } : { value: String(option.value ?? ""), label: String(option.label ?? option.value ?? "") }
    );
}

/**
 * Renders a "Forms" dropdown button.  Clicking shows available forms.
 * Picking a form opens a dialog with the record's current values, custom fields included.
 * Saving sends the changed answers to the record's own edit (lib/forms/record-answers.ts); a form
 * about records that don't exist yet makes them (POST /api/form-fills).
 */
export function ContextualFormsPanel({ placement, context, entityData, onSaved, showEmpty = false, requireModules, triggerLabel, autoOpenSingle }: ContextualFormsPanelProps) {
    const [forms, setForms] = useState<any[]>([]);
    const [openFormId, setOpenFormId] = useState<string | null>(null);

    useEffect(() => {
        let mounted = true;
        loadAvailableForms(placement)
            .then((all) => {
                if (mounted) setForms(all);
            })
            .catch(() => setForms([]));
        return () => {
            mounted = false;
        };
    }, [placement]);

    const availableForms = useMemo(() => {
        return forms
            .filter((form) => placementRuleMatches(form, placement, entityData))
            .filter((form) => !requireModules || requireModules.length === 0 || formHasModules(form, requireModules))
            .sort((a, b) => placementRuleOrder(a, placement) - placementRuleOrder(b, placement));
    }, [entityData, forms, placement, requireModules]);

    if (availableForms.length === 0) {
        if (!showEmpty) return null;
        return (
            <p className="text-xs text-muted-foreground">
                No forms are enabled for this CRM location.
            </p>
        );
    }

    return (
        <>
            {autoOpenSingle && availableForms.length === 1 ? (
                <Button
                    variant="secondary"
                    className="min-h-9 rounded-xl px-3.5"
                    onClick={() => setOpenFormId(availableForms[0].id)}
                >
                    <DescriptionIcon className="size-4" />
                    {triggerLabel || "Forms"}
                </Button>
            ) : (
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <Button
                            variant="secondary"
                            className="min-h-9 rounded-xl px-3.5"
                        >
                            <DescriptionIcon className="size-4" />
                            {triggerLabel || "Forms"}
                            <KeyboardArrowDownIcon className="size-4" />
                        </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="w-52">
                        {availableForms.map((form) => {
                            const rule = placementRuleFor(form, placement);
                            return (
                                <DropdownMenuItem
                                    key={form.id}
                                    onClick={() => setOpenFormId(form.id)}
                                    className="flex-col items-start gap-0 py-2"
                                >
                                    <span className="text-sm font-semibold">{rule?.label || form.name}</span>
                                    {rule?.label && (
                                        <span className="text-xs text-muted-foreground">{form.name}</span>
                                    )}
                                </DropdownMenuItem>
                            );
                        })}
                    </DropdownMenuContent>
                </DropdownMenu>
            )}

            {openFormId && (
                <FormDialog
                    formId={openFormId}
                    context={context}
                    entityData={entityData}
                    placement={placement}
                    // "Also create the opportunity", in the form's CRM placement settings.
                    alsoCreate={placement === "LEAD_DETAIL" && placementRuleFor(forms.find((form) => form.id === openFormId), placement)?.alsoCreate === true}
                    onClose={() => setOpenFormId(null)}
                    onSaved={onSaved}
                />
            )}
        </>
    );
}

function placementRuleFor(form: any, placement: string) {
    const rules = Array.isArray(form?.config?.placementRules) ? form.config.placementRules : [];
    return rules.find((rule: any) => rule.placement === placement && rule.enabled !== false);
}

function placementRuleOrder(form: any, placement: string) {
    return Number(placementRuleFor(form, placement)?.order ?? 0);
}

function placementRuleMatches(form: any, placement: string, entityData?: Record<string, any> | null) {
    const rule = placementRuleFor(form, placement);
    if (!rule) return true;
    const conditions = Array.isArray(rule.conditions) ? rule.conditions.filter((condition: any) => condition.field) : [];
    if (conditions.length === 0) return true;
    const checks = conditions.map((condition: any) => placementConditionMatches(entityData ?? {}, condition));
    return String(rule.conditionLogic ?? "AND") === "OR" ? checks.some(Boolean) : checks.every(Boolean);
}

function placementConditionMatches(entityData: Record<string, any>, condition: any) {
    const [value, expected] = looseSource(condition.field, readEntityValue(entityData, String(condition.field ?? "")), condition.value);
    switch (condition.operator) {
        case "not_equals":
            return String(value ?? "") !== String(expected ?? "");
        case "contains":
            return String(value ?? "").toLowerCase().includes(String(expected ?? "").toLowerCase());
        case "contains_data":
            return value !== undefined && value !== null && String(value).trim() !== "";
        case "not_contains_data":
            return value === undefined || value === null || String(value).trim() === "";
        case "equals":
        default:
            return String(value ?? "") === String(expected ?? "");
    }
}

function readEntityValue(entityData: Record<string, any>, path: string) {
    if (!path) return undefined;
    const normalizedPath = path.replace(/^(lead|opportunity|activity)\./, "");
    const direct = entityData[normalizedPath] ?? entityData[path];
    if (direct !== undefined) return direct;
    return normalizedPath.split(".").reduce<any>((current, key) => current?.[key], entityData);
}

/* ─── Form Dialog ────────────────────────────────────────────────────── */

function FormDialog({
    formId,
    context,
    entityData,
    placement,
    alsoCreate,
    onClose,
    onSaved,
}: {
    formId: string;
    context: ContextualFormsPanelProps["context"];
    entityData?: Record<string, any> | null;
    placement: ContextualFormsPanelProps["placement"];
    alsoCreate: boolean;
    onClose: () => void;
    onSaved?: () => void;
}) {
    const { user } = useAuth();
    const { can } = useRecordAccess();
    const adds = useMemo<AlsoCreate | undefined>(() => (alsoCreate ? {
        opportunity: can("opportunities", "create"),
        activity: can("activities", "create"),
        task: !user || canUseModule(user as any, "tasks", "write"),
    } : undefined), [alsoCreate, can, user]);
    const [form, setForm] = useState<any>(null);
    // The records this form is about, as they were when it opened.
    const [records, setRecords] = useState<LinkedRecords>({});
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    // Something was saved: the page behind reloads when the window closes, and not before (a reload
    // can take this form off the page, and with it what the window has to say).
    const saved = useRef(false);
    const close = () => {
        if (saved.current) onSaved?.();
        onClose();
    };

    useEffect(() => {
        let active = true;
        // Use the public endpoint which returns { name, description, config, isActive }
        // config contains { fields: [...], ... } — same flat format used by public form renderer,
        // and `dependentChoices` when a dropdown of the form depends on another question of it
        // (only this form's own questions and options: nothing the form doesn't already show).
        apiFetch(`/public/forms/${formId}`)
            .then(async (loaded) => {
                const linked = await loadLinkedRecords({ fields: Array.isArray(loaded?.config?.fields) ? loaded.config.fields : [], placement, context, entityData, user: user as any, can });
                if (!active) return;
                setRecords(linked);
                setForm(loaded);
            })
            .catch(() => { if (active) setError("The form couldn't be loaded. Close this window and try again."); })
            .finally(() => { if (active) setLoading(false); });
        return () => { active = false; };
        // Once per opening: a reload of the page behind must not change the answers being typed.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [formId]);

    // Extract the flat fields array from config
    const configFields = useMemo(() => {
        if (!form?.config) return [];
        const cfg = form.config;
        return Array.isArray(cfg.fields) ? cfg.fields : [];
    }, [form]);

    return (
        <StandardDialog
            open
            onClose={close}
            title={form?.name || "Form"}
            subtitle={form?.description || undefined}
            maxWidth="sm"
        >
            {loading ? (
                <div className="flex justify-center py-8">
                    <Loader2 className="size-6 animate-spin text-primary" />
                </div>
            ) : error ? (
                <p role="alert" className="py-5 text-center text-destructive">{error}</p>
            ) : configFields.length > 0 ? (
                <FormRenderer
                    formId={formId}
                    defaultPhoneCountry={form?.config?.defaultPhoneCountry}
                    fields={configFields}
                    sections={Array.isArray(form?.config?.sections) ? form.config.sections : []}
                    tabs={Array.isArray(form?.config?.tabs) ? form.config.tabs : []}
                    dependentChoices={form?.config?.dependentChoices}
                    context={context}
                    records={records}
                    alsoCreate={adds}
                    onSavedSomething={() => { saved.current = true; }}
                    // What the record holds now, so that sending the rest again doesn't send this again.
                    onRecordSaved={(edit, answer) => setRecords((current) => withAnswer(current, edit, answer))}
                    placement={placement}
                    onSuccess={() => {
                        saved.current = true;
                        close();
                    }}
                />
            ) : (
                <p className="py-5 text-center text-muted-foreground">
                    This form has no configured fields.
                </p>
            )}
        </StandardDialog>
    );
}

/* ─── Form Renderer (same field format as public form) ───────────────── */

function FormRenderer({
    formId,
    defaultPhoneCountry,
    fields,
    sections = [],
    tabs = [],
    dependentChoices,
    context,
    records,
    alsoCreate,
    onSavedSomething,
    onRecordSaved,
    placement,
    onSuccess,
}: {
    formId: string;
    defaultPhoneCountry?: string;
    fields: any[];
    sections?: any[];
    tabs?: any[];
    /** Dropdowns whose choices depend on another question of this form (lib/forms/dependent-choices.ts). */
    dependentChoices?: FormDependentChoices;
    context: ContextualFormsPanelProps["context"];
    /** The records of the page this form asks about; empty when it only makes new ones. */
    records: LinkedRecords;
    /** The records this form adds beside its edit of the lead, when its settings say so. */
    alsoCreate?: AlsoCreate;
    /** At least one answer is saved, whatever happens to the rest. */
    onSavedSomething: () => void;
    onRecordSaved: (edit: RecordEdit, answer: unknown) => void;
    placement: ContextualFormsPanelProps["placement"];
    onSuccess: () => void;
}) {
    // formData is keyed by field.id (same as public form)
    const [formData, setFormData] = useState<Record<string, any>>({});
    const [ready, setReady] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [submitted, setSubmitted] = useState(false);
    // Question id -> what to fix, shown under the question.
    const [errors, setErrors] = useState<Record<string, string>>({});
    // What of a kept draft was left out because the record has changed since.
    const [draftNote, setDraftNote] = useState<string | null>(null);
    // One message for the whole form, and the answers that weren't saved.
    const [problem, setProblem] = useState<{ message: string; notSaved: NotSaved[] } | null>(null);
    // Saved, but not all of it: stays open until the person closes it.
    const [partly, setPartly] = useState<NotSaved[] | null>(null);
    const draftKey = userScopedKey(`crm-context-form-draft:${formId}:${placement}:${context.leadId || ""}:${context.opportunityId || ""}:${context.activityId || ""}`);

    // The same visibility the public form and the server use (lib/forms/form-schema.ts). This
    // panel shows one flat form, but a field in a hidden section or tab is still hidden.
    const layout = useMemo<FormLayout>(() => ({ fields, tabs, sections }), [fields, sections, tabs]);
    const shown = useMemo(() => formVisibility(layout, formData).fieldIds, [layout, formData]);
    // Questions about records that exist: their current values, what this person may change, and what is
    // sent where. Null for a form that only makes new records (the Create windows of the lists).
    const record = useMemo(() => (Object.keys(records).length ? formOnRecord({ layout, placement, context, records, alsoCreate }) : null), [layout, placement, context, records, alsoCreate]);
    const visibleFields = useMemo(() => fields
        .filter((field) => shown.has(field.id))
        // Not compulsory: a question this person can't change, or about a record this form doesn't make here.
        .map((field) => (field.required && (record?.locked.has(field.id) || record?.notAsked(formData, shown).has(field.id)) ? { ...field, required: false } : field)), [fields, shown, record, formData]);
    // A dropdown or radio question that depends on another question of this form offers only the
    // choices of that question's answer and is cleared when that answer changes, exactly as the
    // published form does (the same hook); about an existing record it follows the record, as the
    // record's edit window does. The server checks the pair again when the form is saved.
    const choices = useDependentChoices({ layout, choices: dependentChoices, values: formData, shown, record });
    // Said before the save, not after: each save with these answers adds a new one.
    const adds = useMemo(() => record?.adds(formData, shown) ?? "", [record, formData, shown]);
    const notes = useMemo(() => record?.notes(formData, shown) ?? {}, [record, formData, shown]);

    // The record's current values and a kept draft over them, once: later answers are the person's.
    useEffect(() => {
        const saved = storageGet(draftKey);
        const reopened = record?.withDraft(saved);
        const opened = reopened?.values ?? { ...presets(fields), ...parseDraft(saved) };
        setDraftNote(reopened?.note ?? null);
        // A saved or pre-filled choice that doesn't belong to its parent's answer is left out.
        setFormData(choices.settle(opened));
        setReady(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // About a record, a draft holds only what the person changed.
    const draft = useMemo(() => (record ? record.draftOf(formData) : Object.keys(formData).length ? JSON.stringify(formData) : null), [record, formData]);
    useEffect(() => {
        if (!ready || submitted || partly) return;
        if (draft) storageSet(draftKey, draft);
        else if (record) storageRemove(draftKey);
    }, [draftKey, draft, ready, record, submitted, partly]);

    const handleChange = (id: string, value: any) => {
        // A choice that no longer belongs to the new answer is cleared, and the person is told.
        const { next, cleared } = choices.change(formData, id, value);
        setFormData(next);
        setErrors((current) => {
            const left = { ...current };
            for (const gone of [id, ...cleared.map((item) => item.fieldId)]) delete left[gone];
            return left;
        });
    };
    // A dependent question's choices for the answers as they are; every option of its own otherwise.
    const optionsOf = (field: any) => choices.offeredById[field.id]?.options ?? normalizeOptions(field.options);
    // The record's own choice when it isn't among those: always shown, never lost.
    const unlistedOf = (field: any) => record?.unlisted(field.id, formData, shown) ?? [];

    // Each message goes under its question, and the first one gets the focus.
    const showErrors = (messages: Record<string, string>, message: string, notSaved: NotSaved[] = []) => {
        setErrors(messages);
        setProblem({ message, notSaved });
        const first = visibleFields.find((field) => messages[field.id]);
        if (first) window.setTimeout(() => {
            const element = document.getElementById(`ctx-field-${first.id}`) ?? document.getElementById(`ctx-field-${first.id}-error`);
            element?.focus();
            element?.scrollIntoView({ block: "center" });
        }, 0);
    };
    const NEEDS_FIXING = "Some answers need fixing. See the message beside each one.";

    const finish = (message: string) => {
        toast.success(message);
        storageRemove(draftKey);
        setSubmitted(true);
        setTimeout(onSuccess, 800);
    };

    const createRecords = (answers: Record<string, unknown>) => apiFetch<{ warnings?: string[] }>("/form-fills", {
        method: "POST",
        body: JSON.stringify({ formId, placement, context, answers }),
    });

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (submitting) return;
        setProblem(null);

        // The checks the server makes for this fill (POST /api/form-fills).
        const checked = checkFormValues(layout, formData, { phoneCountry: phoneCountry(defaultPhoneCountry), notNeeded: choices.notNeeded });

        if (record) {
            // Answers about records that exist go to those records' own edits; see lib/forms/record-answers.ts.
            const plan = record.plan(formData, shown, checked);
            if (Object.keys(plan.errors).length) {
                showErrors(plan.errors, NEEDS_FIXING);
                return;
            }
            setErrors({});
            if (!plan.edits.length && !plan.fill) {
                setProblem({ message: plan.notSaved.length ? "Nothing was saved." : "Nothing to save: no answer was changed.", notSaved: plan.notSaved });
                return;
            }
            setSubmitting(true);
            const save = await sendRecordPlan(plan, {
                edit: (edit) => apiFetch(`${RECORD_PATHS[edit.module]}/${edit.id}`, { method: "PATCH", body: JSON.stringify(edit.body) }),
                fill: createRecords,
            });
            if (save.savedSomething) onSavedSomething();
            save.warnings.forEach((warning) => toast.warning(warning));
            for (const { edit, record: answer } of save.done) {
                onRecordSaved(edit, answer);
                // The boxes follow the record, or a value a colleague changed meanwhile would be written back.
                setFormData((current) => record.afterEdit(current, edit, answer));
            }
            if (save.failure) {
                const { fieldErrors, message } = describeFailure(save);
                showErrors(fieldErrors, message, save.notSaved);
                setSubmitting(false);
            } else if (!save.notSaved.length) {
                finish(save.filled && adds ? `Saved, with ${adds} added.` : save.done.length ? "Updated successfully!" : "Saved successfully!");
            } else if (save.savedSomething) {
                storageRemove(draftKey);
                setPartly(save.notSaved);
            } else {
                setProblem({ message: "Nothing was saved.", notSaved: save.notSaved });
                setSubmitting(false);
            }
            return;
        }

        if (!checked.ok) {
            showErrors(checked.fieldErrors, NEEDS_FIXING);
            return;
        }
        setErrors({});
        setSubmitting(true);
        try {
            const answers: Record<string, any> = {};
            visibleFields.forEach((f) => {
                if (formData[f.id] !== undefined) {
                    answers[f.mapping || f.label || f.id] = formData[f.id];
                    answers[f.id] = formData[f.id];
                }
            });
            const result = await createRecords(answers);
            if (Array.isArray(result?.warnings)) {
                result.warnings.forEach((warning) => toast.warning(warning));
            }
            finish("Saved successfully!");
        } catch (error: any) {
            const refused = error?.body?.fieldErrors;
            showErrors(refused && typeof refused === "object" ? refused : {}, refused ? NEEDS_FIXING : error?.message || "The form couldn't be saved. Try again.");
            setSubmitting(false);
        }
    };

    if (submitted) {
        return (
            <div className="py-6 text-center">
                <CheckCircleIcon className="mx-auto mb-3 size-12 text-primary" />
                <h3 className="mb-1 text-lg font-bold">Saved!</h3>
                <p className="text-muted-foreground">
                    Data has been updated successfully.
                </p>
            </div>
        );
    }

    if (partly) {
        return (
            <div role="alert" className="space-y-3">
                <p className="text-sm font-semibold">{partly.length === 1 ? "Saved, except one answer:" : `Saved, except ${partly.length} answers:`}</p>
                <NotSavedList items={partly} />
                <div className="flex justify-end"><Button type="button" onClick={onSuccess}>Close</Button></div>
            </div>
        );
    }

    const clearDraft = () => {
        storageRemove(draftKey);
        // On a record's page the form goes back to the record's own values.
        setFormData(record ? record.opening() : {});
        setErrors({});
        setProblem(null);
        setDraftNote(null);
        choices.forget();
        toast.success("Draft cleared");
    };

    const describedBy = (field: any) => [
        dependentHelpId(choices, field, `ctx-field-${field.id}`),
        notes[field.id] ? `ctx-field-${field.id}-note` : null,
        errors[field.id] ? `ctx-field-${field.id}-error` : null,
    ].filter(Boolean).join(" ") || undefined;
    const inputProps = (field: any) => ({ disabled: record?.locked.has(field.id) || undefined, "aria-invalid": errors[field.id] ? true : undefined, "aria-describedby": describedBy(field) });

    return (
        <form onSubmit={handleSubmit}>
            {/* Nothing can be typed while it saves: the boxes take the record's answer afterwards. */}
            <fieldset disabled={submitting} className="min-w-0">
            <DependentChoicesStatus choices={choices} />
            {draftNote && <p role="status" className="mb-3 rounded-md bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">{draftNote}</p>}
            {ready && draft !== null && (
                <div className="mb-3 flex items-center justify-between rounded-lg border bg-muted/30 px-2.5 py-1.5">
                    <span className="text-xs text-muted-foreground">Draft is saved automatically on this device.</span>
                    <Button type="button" size="sm" variant="ghost" onClick={clearDraft}>Clear draft</Button>
                </div>
            )}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {visibleFields.map((field) => (
                    <div
                        key={field.id}
                        className={formFieldKind(field) === "textarea" ? "col-span-1 min-w-0 sm:col-span-2" : "col-span-1 min-w-0"}
                    >
                        {formFieldKind(field) === "hidden" ? (
                            <input type="hidden" value={formData[field.id] || ""} readOnly />
                        ) : formFieldKind(field) === "phone" ? (
                            <div className="space-y-1.5"><Label htmlFor={`ctx-field-${field.id}`}>{field.label}{field.required && " *"}</Label><PhoneInput defaultCountry={phoneCountry(defaultPhoneCountry)} id={`ctx-field-${field.id}`} {...inputProps(field)} value={formData[field.id] || ""} onChange={value => handleChange(field.id, value)} /></div>
                        ) : formFieldKind(field) === "textarea" ? (
                            <div className="space-y-1.5">
                                <Label htmlFor={`ctx-field-${field.id}`}>{field.label}{field.required && " *"}</Label>
                                <Textarea
                                    id={`ctx-field-${field.id}`}
                                    {...inputProps(field)}
                                    placeholder={field.placeholder}
                                    value={formData[field.id] || ""}
                                    onChange={(e) => handleChange(field.id, e.target.value)}
                                    required={field.required}
                                    rows={3}
                                />
                                {field.helpText && (
                                    <p className="text-xs text-muted-foreground">{field.helpText}</p>
                                )}
                            </div>
                        ) : formFieldKind(field) === "select" ? (
                            <div className="space-y-1.5">
                                <Label htmlFor={`ctx-field-${field.id}`}>{field.label}{field.required && !choices.notNeeded.has(field.id) && " *"}</Label>
                                <Select
                                    // "" (not undefined) once emptied, so a cleared choice leaves the box too.
                                    value={formData[field.id] || (record || choices.offeredById[field.id] ? "" : undefined)}
                                    onValueChange={(v) => handleChange(field.id, v)}
                                    disabled={record?.locked.has(field.id)}
                                >
                                    <SelectTrigger id={`ctx-field-${field.id}`} className="w-full" aria-invalid={errors[field.id] ? true : undefined} aria-describedby={describedBy(field)}>
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {unlistedOf(field).map((item) => <SelectItem key={`unlisted:${item.value}`} value={item.value}>{item.value} {item.note}</SelectItem>)}
                                        {optionsOf(field).map((opt: { value: string; label: string }) => (
                                            <SelectItem key={opt.value} value={opt.value}>
                                                {opt.label}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                {field.mapping === "opportunity.opportunityTypeId" && placement === "OPPORTUNITY_DETAIL" && Boolean(context.opportunityId) ? (
                                    <p className="text-xs text-muted-foreground">Opportunity Type can&apos;t be changed here.</p>
                                ) : field.helpText && (
                                    <p className="text-xs text-muted-foreground">{field.helpText}</p>
                                )}
                                <DependentChoiceLines choices={choices} field={field} answered={!!formData[field.id]} inputId={`ctx-field-${field.id}`} />
                            </div>
                        ) : formFieldKind(field) === "multi" ? (
                            <div className="space-y-1.5" role="group" aria-label={field.label} aria-describedby={describedBy(field)}>
                                <p className="text-sm font-semibold">
                                    {field.label}
                                    {field.required && <span className="ml-0.5 text-destructive">*</span>}
                                </p>
                                <div className="space-y-1.5">
                                    {[...unlistedOf(field).map((item) => ({ value: item.value, label: `${item.value} ${item.note}` })), ...normalizeOptions(field.options)].map((opt) => (
                                        <label key={opt.value} className="flex items-center gap-2 text-sm">
                                            <Checkbox
                                                disabled={record?.locked.has(field.id)}
                                                checked={(formData[field.id] || []).includes(opt.value)}
                                                onCheckedChange={(checked) => {
                                                    const current = formData[field.id] || [];
                                                    handleChange(
                                                        field.id,
                                                        checked
                                                            ? [...current, opt.value]
                                                            : current.filter((v: string) => v !== opt.value)
                                                    );
                                                }}
                                            />
                                            {opt.label}
                                        </label>
                                    ))}
                                </div>
                                {field.helpText && (
                                    <p className="text-xs text-muted-foreground">{field.helpText}</p>
                                )}
                            </div>
                        ) : formFieldKind(field) === "boolean" ? (
                            <div className="space-y-1.5">
                                <label className="flex items-center gap-2 text-sm font-semibold">
                                    <Checkbox
                                        id={`ctx-field-${field.id}`}
                                        {...inputProps(field)}
                                        checked={formData[field.id] === true || formData[field.id] === "true"}
                                        onCheckedChange={(checked) => handleChange(field.id, checked === true)}
                                    />
                                    <span>{field.label}{field.required && <span className="ml-0.5 text-destructive">*</span>}</span>
                                </label>
                                {field.helpText && (
                                    <p className="text-xs text-muted-foreground">{field.helpText}</p>
                                )}
                            </div>
                        ) : formFieldKind(field) === "radio" ? (
                            <div className="space-y-1.5">
                                <p className="text-sm font-semibold">
                                    {field.label}
                                    {field.required && !choices.notNeeded.has(field.id) && <span className="ml-0.5 text-destructive">*</span>}
                                </p>
                                <RadioGroup
                                    value={formData[field.id] || ""}
                                    onValueChange={(v) => handleChange(field.id, v)}
                                    disabled={record?.locked.has(field.id)}
                                    aria-label={field.label}
                                    aria-describedby={describedBy(field)}
                                >
                                    {[...unlistedOf(field).map((item) => ({ value: item.value, label: `${item.value} ${item.note}` })), ...optionsOf(field)].map((opt: { value: string; label: string }) => (
                                        <label key={opt.value} className="flex items-center gap-2 text-sm">
                                            <RadioGroupItem value={opt.value} />
                                            {opt.label}
                                        </label>
                                    ))}
                                </RadioGroup>
                                <DependentChoiceLines choices={choices} field={field} answered={!!formData[field.id]} inputId={`ctx-field-${field.id}`} />
                            </div>
                        ) : (
                            <div className="space-y-1.5">
                                <Label htmlFor={`ctx-field-${field.id}`}>{field.label}{field.required && " *"}</Label>
                                <Input
                                    id={`ctx-field-${field.id}`}
                                    {...inputProps(field)}
                                    type={
                                        formFieldKind(field) === "number" ? "number"
                                            : field.type === "EMAIL" ? "email"
                                                : field.type === "DATE" ? "date"
                                                    : wantsTime(field) && record?.has(field.id) ? "datetime-local"
                                                        : "text"
                                    }
                                    step={formFieldKind(field) === "number" ? "any" : undefined}
                                    placeholder={field.placeholder}
                                    value={formData[field.id] ?? ""}
                                    onChange={(e) => handleChange(field.id, e.target.value)}
                                    required={field.required}
                                />
                                {field.helpText && (
                                    <p className="text-xs text-muted-foreground">{field.helpText}</p>
                                )}
                            </div>
                        )}
                        {notes[field.id] && formFieldKind(field) !== "hidden" ? <p id={`ctx-field-${field.id}-note`} className="mt-1 text-xs text-muted-foreground">{notes[field.id]}</p> : null}
                        {errors[field.id] ? <p id={`ctx-field-${field.id}-error`} tabIndex={-1} className="mt-1 text-xs font-medium text-destructive">{errors[field.id]}</p> : null}
                    </div>
                ))}

                <div className="col-span-1 mt-1 space-y-2 sm:col-span-2">
                    {problem && (
                        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
                            <p className="text-destructive">{problem.message}</p>
                            {problem.notSaved.length > 0 && <NotSavedList items={problem.notSaved} />}
                        </div>
                    )}
                    {adds && <p role="status" className="text-sm text-muted-foreground">Saving also adds {adds} to this lead.</p>}
                    <Button type="submit" disabled={submitting} className="w-full font-bold">
                        {submitting ? (
                            <>
                                <Loader2 className="size-4 animate-spin" />
                                Saving…
                            </>
                        ) : (
                            "Save Changes"
                        )}
                    </Button>
                </div>
            </div>
            </fieldset>
        </form>
    );
}

// The answers that aren't on any record, each with the reason.
function NotSavedList({ items }: { items: NotSaved[] }) {
    return (
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
            {items.map((item, index) => <li key={`${item.fieldId}:${index}`} className="break-words"><span className="font-medium">{item.label}</span>: {item.reason}</li>)}
        </ul>
    );
}

// The form's own presets, for records that don't exist yet.
function presets(fields: any[]) {
    return Object.fromEntries(fields.filter((field) => field.defaultValue).map((field) => [field.id, field.defaultValue]));
}

function parseDraft(value: string | null) {
    if (!value) return {};
    try {
        return JSON.parse(value);
    } catch {
        return {};
    }
}
