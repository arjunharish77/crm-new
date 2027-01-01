"use client";

import { useMemo, useState } from "react";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useDroppable, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowDown, ArrowUp, CopyPlus, GripVertical, ListPlus, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { StandardDialog } from "@/components/common/standard-dialog";
import { PortalSiteProvider } from "@/components/portal-site/context";
import { PortalPageView } from "@/components/portal-site/page-view";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Segmented } from "@/components/ui/segmented";
import { makeNode, newId } from "@/lib/portals/blocks";
import type { PortalDocument } from "@/lib/portals/document";
import { FIELD_KEY, FIELD_TYPES, CHOICE_TYPES, NO_ANSWER_TYPES, UPLOAD_TYPES, allFields, type FieldType, type FormCondition, type FormRule, type PortalField, type PortalForm, type PortalStep, type StepOpens } from "@/lib/portals/forms";
import { packOf, type MapTarget } from "@/lib/portals/packs";
import { recordTargets } from "@/lib/portals/record-answers";
import { getDisplaySettings } from "@/lib/date-format";
import type { SitePage } from "@/lib/portals/site-types";
import { cn } from "@/lib/utils";
import { swapped } from "./block-settings";
import { useBuilder, useBuilderBase, useBuilderExtras, useBuilderUi } from "./builder-context";
import { ChoiceControl, Group, NumberControl, PanelTop, SwitchControl, TextControl } from "./controls";
import { changeField, copyForm, findField, FIRST_OPTIONS, insertField, keptOptions, keyFor, keysOf, moveField, newField, newForm, newStep, readChoices, removeField, stepField, targetsFor } from "./forms-edit";

// The forms of the portal: steps and questions in the middle, the chosen question at the right.

const pairs = (entries: Record<string, string>) => Object.entries(entries).map(([value, label]) => ({ value, label }));
const TYPE_GROUPS: Array<[string, FieldType[]]> = [["Words and numbers", ["text", "textarea", "email", "phone", "number", "date", "address", "country"]], ["Choices", ["yesno", "select", "radio", "multiselect", "consent"]], ["More", ["file", "repeat", "programme", "intake"]], ["Only text", ["heading", "paragraph"]]];

export function useOpenForm(): PortalForm | null {
    const { formId } = useBuilderUi();
    return useBuilder((state) => state.document.forms.find((form) => form.id === formId) ?? state.document.forms[0] ?? null);
}
export function useFormEdit(formId: string | undefined) {
    const { edit } = useBuilderBase();
    return (change: (form: PortalForm) => PortalForm, group?: string) => edit((document) => ({ ...document, forms: document.forms.map((form) => form.id === formId ? change(form) : form) }), group ? { group: `form.${formId}.${group}` } : undefined);
}
/** Which kinds of question fit: files only after signing in, programmes only where there is a catalogue. */
const typeFits = (type: FieldType, form: PortalForm, packKey: string, inGroup: boolean) => (type !== "file" || (form.purpose === "SUBMISSION" && !inGroup)) && (type !== "repeat" || !inGroup) && ((type !== "programme" && type !== "intake") || packKey === "education");

function AddQuestion({ form, inGroup = false, onAdd, label = "Add question" }: { form: PortalForm; inGroup?: boolean; onAdd: (type: FieldType) => void; label?: string }) {
    const { readOnly, packKey } = useBuilderBase();
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild><Button type="button" size="xs" variant="outline" disabled={readOnly}><Plus />{label}</Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-96 overflow-y-auto">
                {TYPE_GROUPS.map(([title, types], at) => <div key={title}>{at ? <DropdownMenuSeparator /> : null}<DropdownMenuLabel>{title}</DropdownMenuLabel>{types.filter((type) => typeFits(type, form, packKey, inGroup)).map((type) => <DropdownMenuItem key={type} onSelect={() => onAdd(type)}>{FIELD_TYPES[type]}</DropdownMenuItem>)}</div>)}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

export function FormsMiddle() {
    const { store, edit, setUi, readOnly } = useBuilderBase(), { fieldId } = useBuilderUi(), forms = useBuilder((state) => state.document.forms), form = useOpenForm(), change = useFormEdit(form?.id), askText = useAskText(), confirm = useConfirm();
    const [view, setView] = useState<"questions" | "preview">("questions");
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
    const add = (purpose: PortalForm["purpose"]) => { const made = newForm(purpose, purpose === "ENQUIRY" ? "Enquiry" : "Application form"); edit((document) => ({ ...document, forms: [...document.forms, made] })); setUi({ formId: made.id, fieldId: null }); };
    const addButton = (
        <DropdownMenu><DropdownMenuTrigger asChild><Button type="button" size="xs" variant="outline" disabled={readOnly || forms.length >= 30}><Plus />Add form</Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start"><DropdownMenuItem onSelect={() => add("ENQUIRY")}><span><span className="block">Enquiry</span><span className="block text-xs text-muted-foreground">Anyone can send it; it makes a lead</span></span></DropdownMenuItem><DropdownMenuItem onSelect={() => add("SUBMISSION")}><span><span className="block">Application or request</span><span className="block text-xs text-muted-foreground">After signing in, saved step by step</span></span></DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
    );
    if (!form) return <div className="flex-1 overflow-auto"><EmptyState title="No forms yet" description="An enquiry makes a lead. An application or request is filled in after signing in." action={addButton} /></div>;
    const addField = (stepId: string, type: FieldType, groupId?: string) => { const step = form.steps.find((entry) => entry.id === stepId)!, group = groupId ? findField(form, groupId)?.field : null, inner = group?.type === "repeat" ? group.fields : null, field = newField(type, inner ? inner.map((part) => part.key) : keysOf(form)); change((now) => insertField(now, field, { stepId, groupId, index: inner ? inner.length : step.fields.length })); setUi({ fieldId: field.id }); };
    const dropped = ({ active, over }: DragEndEvent) => {
        if (!over || active.id === over.id) return;
        const from = findField(form, String(active.id)), step = form.steps.find((entry) => `step:${entry.id}` === over.id), at = step ? null : findField(form, String(over.id));
        if (!from) return;
        if (step) change((now) => moveField(now, from.field.id, { stepId: step.id, index: step.fields.length })); else if (at) change((now) => moveField(now, from.field.id, { stepId: at.stepId, index: at.index }));
    };
    const removeForm = async () => {
        if (!(await confirm({ title: `Delete the form "${form.name}"?`, description: "What people sent in with it stays in the CRM. Blocks and buttons that use it need another form.", confirmLabel: "Delete form", destructive: true }))) return;
        edit((document) => ({ ...document, forms: document.forms.filter((entry) => entry.id !== form.id) })); setUi({ formId: null, fieldId: null });
    };
    const rename = async () => { const name = await askText({ title: "Rename form", label: "Name", confirmLabel: "Save changes", defaultValue: form.name, required: true, singleLine: true }); if (name?.trim()) change((now) => ({ ...now, name: name.trim().slice(0, 120) })); };
    return (
        <div className="flex min-h-0 flex-1 flex-col bg-background">
            <div className="flex flex-wrap items-center gap-2 border-b bg-card px-3 py-2">
                <div className="w-56"><ChoiceControl label="Form" quiet value={form.id} choices={forms.map((entry) => ({ value: entry.id, label: entry.name }))} onChange={(formId) => setUi({ formId: formId ?? null, fieldId: null })} /></div>
                <span className="text-xs text-muted-foreground">{form.purpose === "ENQUIRY" ? "Anyone can send it; it makes a lead" : "After signing in"}</span>
                <Segmented label="Show" value={view} onChange={setView} options={[{ value: "questions", label: "Questions" }, { value: "preview", label: "Preview" }]} />
                <span className="flex-1" />{addButton}
                <DropdownMenu><DropdownMenuTrigger asChild><Button type="button" size="icon-xs" variant="outline" disabled={readOnly} aria-label={`More for the form ${form.name}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
                    <DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => void rename()}>Rename</DropdownMenuItem><DropdownMenuItem onSelect={() => { const made = copyForm(form); edit((document) => ({ ...document, forms: [...document.forms, made] })); setUi({ formId: made.id, fieldId: null }); }}><CopyPlus />Make a copy</DropdownMenuItem><DropdownMenuSeparator /><DropdownMenuItem variant="destructive" onSelect={() => void removeForm()}><Trash2 />Delete</DropdownMenuItem></DropdownMenuContent>
                </DropdownMenu>
            </div>
            {view === "preview" ? <FormPreview form={form} /> : (
                <div className="min-h-0 flex-1 overflow-auto p-4" onClick={(event) => { if (event.target === event.currentTarget) setUi({ fieldId: null }); }}>
                    <DndContext id="portal-form" sensors={sensors} collisionDetection={closestCenter} onDragEnd={dropped}>
                        <ol className="mx-auto max-w-2xl space-y-3">
                            {form.steps.map((step, at) => (
                                <li key={step.id} className={cn("rounded-lg border bg-card", fieldId === step.id && "border-primary")}>
                                    <div className="flex items-center gap-1 border-b px-2 py-1">
                                        <button type="button" onClick={() => setUi({ fieldId: step.id })} className="h-7 min-w-0 flex-1 truncate rounded px-1 text-left text-sm font-semibold hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><span className="mr-1.5 text-muted-foreground">{at + 1}</span>{step.title}{step.showIf ? <span className="ml-2 text-xs font-normal text-muted-foreground">only sometimes</span> : null}{step.opens ? <span className="ml-2 text-xs font-normal text-muted-foreground">waits</span> : null}</button>
                                        {readOnly ? null : <DropdownMenu><DropdownMenuTrigger asChild><Button type="button" size="icon-xs" variant="ghost" aria-label={`More for the step ${step.title}`}><MoreHorizontal /></Button></DropdownMenuTrigger><DropdownMenuContent align="end">
                                            <DropdownMenuItem disabled={!at} onSelect={() => change((now) => ({ ...now, steps: swapped(now.steps, at, -1) }))}>Move up</DropdownMenuItem><DropdownMenuItem disabled={at === form.steps.length - 1} onSelect={() => change((now) => ({ ...now, steps: swapped(now.steps, at, 1) }))}>Move down</DropdownMenuItem>
                                            <DropdownMenuItem variant="destructive" disabled={form.steps.length === 1} onSelect={async () => { if (!step.fields.length || await confirm({ title: `Delete the step "${step.title}" and its ${step.fields.length} question${step.fields.length === 1 ? "" : "s"}?`, confirmLabel: "Delete step", destructive: true })) change((now) => ({ ...now, steps: now.steps.filter((entry) => entry.id !== step.id) })); }}><Trash2 />Delete</DropdownMenuItem>
                                        </DropdownMenuContent></DropdownMenu>}
                                    </div>
                                    <StepFields step={step}>
                                        <SortableContext items={step.fields.map((field) => field.id)} strategy={verticalListSortingStrategy}>
                                            {step.fields.map((field) => <Question key={field.id} field={field} chosenId={fieldId} onChoose={(id) => setUi({ fieldId: id })} onAddInner={(type) => addField(step.id, type, field.id)} form={form} />)}
                                        </SortableContext>
                                        {!step.fields.length ? <li className="px-3 py-3 text-xs text-muted-foreground">No questions in this step yet.</li> : null}
                                    </StepFields>
                                    <div className="px-2 pb-2"><AddQuestion form={form} onAdd={(type) => addField(step.id, type)} /></div>
                                </li>
                            ))}
                        </ol>
                    </DndContext>
                    <div className="mx-auto mt-3 max-w-2xl"><Button type="button" size="xs" variant="outline" disabled={readOnly || form.steps.length >= 20} onClick={() => { const step = newStep(`Step ${store.get().document.forms.find((entry) => entry.id === form.id)!.steps.length + 1}`); change((now) => ({ ...now, steps: [...now.steps, step] })); setUi({ fieldId: step.id }); }}><ListPlus />Add step</Button></div>
                </div>
            )}
        </div>
    );
}
function StepFields({ step, children }: { step: PortalStep; children: React.ReactNode }) {
    const { setNodeRef, isOver } = useDroppable({ id: `step:${step.id}` });
    return <ul ref={setNodeRef} className={cn("p-1.5", isOver && "bg-primary/5")}>{children}</ul>;
}
function Question({ field, form, chosenId, onChoose, onAddInner }: { field: PortalField; form: PortalForm; chosenId: string | null; onChoose: (id: string) => void; onAddInner: (type: FieldType) => void }) {
    const { readOnly } = useBuilderBase(), { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: field.id, disabled: readOnly });
    const row = (entry: PortalField) => (
        <button type="button" aria-pressed={chosenId === entry.id} onClick={() => onChoose(entry.id)} className={cn("flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", chosenId === entry.id && "bg-selected")}>
            <span className="min-w-0 truncate">{entry.label}{entry.required ? <span className="text-destructive" title="Needed"> *</span> : null}</span><span className="ml-auto shrink-0 text-xs text-muted-foreground">{entry.showIf ? "only sometimes, " : ""}{FIELD_TYPES[entry.type].toLowerCase()}</span>
        </button>
    );
    return (
        <li ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={cn("relative", isDragging && "z-10 rounded-md bg-card opacity-80 shadow-menu")}>
            <div className="flex items-center">{readOnly ? null : <button ref={setActivatorNodeRef} type="button" {...attributes} {...listeners} aria-label={`Move ${field.label}`} className="flex h-8 w-5 shrink-0 touch-none cursor-grab items-center justify-center text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><GripVertical className="size-3.5" /></button>}{row(field)}</div>
            {field.type === "repeat" ? <div className="ml-8 border-l-2 pl-2"><ul>{field.fields.map((part) => <li key={part.id} className="flex">{row(part)}</li>)}</ul><div className="py-1"><AddQuestion form={form} inGroup label="Add to this group" onAdd={onAddInner} /></div></div> : null}
        </li>
    );
}

/** The form as visitors get it, drawn by the portal's own block. Nothing is sent from here. */
function FormPreview({ form }: { form: PortalForm }) {
    const { portalId, packKey, settings, assetBase } = useBuilderBase(), document = useBuilder((state) => state.document);
    const page = useMemo<SitePage>(() => {
        const block = form.purpose === "ENQUIRY" ? makeNode({ type: "enquiryForm", props: { formId: form.id } }) : makeNode("submissionForm");
        const shown: PortalDocument = { ...document, forms: [form], pages: [{ id: "preview", path: "", title: form.name, kind: form.purpose === "ENQUIRY" ? "PUBLIC" : "SIGNED_IN", noindex: true, hideHeader: true, hideFooter: true, sections: [{ ...makeNode({ type: "section", children: [] }), children: [block] }] }] };
        return {
            mode: "preview", portalId, timeZone: getDisplaySettings().timezone, pack: { key: packKey, words: packOf(packKey).words }, document: shown, pageId: "preview", param: null, language: document.languages.main,
            account: form.purpose === "ENQUIRY" ? null : { id: "sample", name: "Sample person", email: "sample@example.com", phone: null, emailVerified: true, phoneVerified: false, kind: "PERSON", locale: null },
            signIn: { mode: settings.signIn.mode, phoneChannel: settings.signIn.phoneChannel, consentText: settings.privacy.consentText, marketingText: settings.privacy.marketingText ?? null, guardianAge: settings.privacy.guardianAge, guardianText: settings.privacy.guardianText },
            uploads: { open: true, maxMb: settings.uploads.maxMb }, questions: false, partner: { mode: "OFF" },
        };
    }, [form, document, portalId, packKey, settings]);
    return <div className="min-h-0 flex-1 overflow-auto bg-muted p-4"><div className="mx-auto max-w-4xl overflow-hidden border shadow-sm" onClickCapture={(event) => { if (event.target instanceof Element && event.target.closest("a[href]")) event.preventDefault(); }}><PortalSiteProvider page={page} base="" assetBase={assetBase}><PortalPageView /></PortalSiteProvider></div></div>;
}

/** The right side while forms are open: the chosen question or step, else the form itself. */
export function FormInspector() {
    const form = useOpenForm(), { fieldId } = useBuilderUi();
    if (!form) return null;
    const step = form.steps.find((entry) => entry.id === fieldId), found = fieldId ? findField(form, fieldId) : null;
    return found ? <QuestionSettings key={found.field.id} form={form} field={found.field} stepId={found.stepId} groupId={found.groupId} /> : step ? <StepSettings key={step.id} form={form} step={step} /> : <FormSettings key={form.id} form={form} />;
}
const needed = (text: string) => text.trim() ? null : "This is needed";

function FormSettings({ form }: { form: PortalForm }) {
    const { readOnly } = useBuilderBase(), change = useFormEdit(form.id), set = (next: Partial<PortalForm>) => change((now) => ({ ...now, ...next }), Object.keys(next).join());
    return (
        <>
            <PanelTop title="Form" />
            <div className="space-y-3 p-3">
                <TextControl label="Name" help="Only you and your team see it" value={form.name} max={120} check={needed} onChange={(name) => set({ name })} disabled={readOnly} />
                <TextControl label="Words on the last button" value={form.submitLabel} max={60} onChange={(submitLabel) => set({ submitLabel })} disabled={readOnly} />
                <TextControl label="Confirmed before sending" help="Leave empty for none" value={form.declaration ?? ""} long max={3000} placeholder="I confirm that everything I wrote is true." onChange={(text) => change((now) => { const { declaration: _, ...rest } = now; return text.trim() ? { ...rest, declaration: text } : rest; }, "declaration")} disabled={readOnly} />
                <TextControl label="Title after sending" value={form.successTitle} max={200} onChange={(successTitle) => set({ successTitle })} disabled={readOnly} />
                <TextControl label="Text after sending" value={form.successText} long max={2000} onChange={(successText) => set({ successText })} disabled={readOnly} />
            </div>
        </>
    );
}
function StepSettings({ form, step }: { form: PortalForm; step: PortalStep }) {
    const { readOnly } = useBuilderBase(), change = useFormEdit(form.id);
    const set = (next: Partial<PortalStep>) => change((now) => ({ ...now, steps: now.steps.map((entry) => { if (entry.id !== step.id) return entry; const made = { ...entry, ...next } as Record<string, unknown>; for (const key of Object.keys(made)) if (made[key] === undefined) delete made[key]; return made as PortalStep; }) }), `${step.id}.${Object.keys(next).join()}`);
    return (
        <>
            <PanelTop title="Step" />
            <div className="space-y-3 border-b p-3">
                <TextControl label="Title" value={step.title} max={300} check={needed} onChange={(title) => set({ title })} disabled={readOnly} />
                <TextControl label="Text under the title" value={step.description ?? ""} long max={1000} onChange={(text) => set({ description: text.trim() ? text : undefined })} disabled={readOnly} />
            </div>
            <Group title="When it is asked"><ConditionEditor form={form} ownKeys={step.fields.map((field) => field.key)} value={step.showIf} onChange={(showIf) => set({ showIf })} /></Group>
            {form.purpose === "SUBMISSION" || step.opens ? <Group title="When it opens"><OpensEditor form={form} step={step} onChange={(opens) => set({ opens })} /></Group> : null}
        </>
    );
}

/** What a step waits for: fees that can be paid before sending in, and other steps. Nothing: open from the start. */
function OpensEditor({ form, step, onChange }: { form: PortalForm; step: PortalStep; onChange: (opens: StepOpens | undefined) => void }) {
    const { readOnly, portalId } = useBuilderBase(), { options } = useBuilderExtras(), feeIds = step.opens?.feeIds ?? [], steps = step.opens?.steps ?? [];
    const known = (options?.fees ?? []).filter((fee) => !fee.portalId || fee.portalId === portalId), early = known.filter((fee) => fee.dueWhen === "BEFORE_START" || fee.dueWhen === "BEFORE_SUBMIT" || feeIds.includes(fee.id));
    const put = (next: { feeIds?: string[]; steps?: string[] }) => { const made = { feeIds, steps, ...next }, opens = { ...(made.feeIds.length ? { feeIds: made.feeIds } : {}), ...(made.steps.length ? { steps: made.steps } : {}) }; onChange(Object.keys(opens).length ? opens : undefined); };
    const turned = (list: string[], id: string, on: boolean) => on ? [...list, id] : list.filter((entry) => entry !== id);
    const rows = [
        { title: "After these fees are paid", chosen: feeIds, set: (next: string[]) => put({ feeIds: next }), choices: [...early.map((fee) => ({ id: fee.id, label: fee.name })), ...(options ? feeIds.filter((id) => !known.some((fee) => fee.id === id)).map((id) => ({ id, label: "A fee that isn't there any more" })) : [])], none: options ? "No fee is due before sending in. Add one under Payments, Fees." : "Loading the fees." },
        { title: "After these steps are complete", chosen: steps, set: (next: string[]) => put({ steps: next }), choices: [...form.steps.filter((entry) => entry.id !== step.id || steps.includes(entry.id)).map((entry) => ({ id: entry.id, label: entry.title })), ...steps.filter((id) => !form.steps.some((entry) => entry.id === id)).map((id) => ({ id, label: "A step that isn't there any more" }))], none: "There is no other step." },
    ];
    return (
        <div className="space-y-3">
            {!step.opens ? <p className="text-xs text-muted-foreground">Open from the start. Choose what it should wait for.</p> : null}
            {rows.map((row) => (
                <fieldset key={row.title} disabled={readOnly} className="space-y-1">
                    <legend className="mb-1 text-xs font-medium">{row.title}</legend>
                    {row.choices.map((choice) => <label key={choice.id} className="flex min-h-6 items-center gap-2 text-sm"><Checkbox checked={row.chosen.includes(choice.id)} onCheckedChange={(on) => row.set(turned(row.chosen, choice.id, on === true))} disabled={readOnly} /><span className="min-w-0 truncate">{choice.label}</span></label>)}
                    {row.choices.length ? null : <p className="text-xs text-muted-foreground">{row.none}</p>}
                </fieldset>
            ))}
            {feeIds.length ? <p className="text-xs text-muted-foreground">A fee that isn&apos;t charged to somebody doesn&apos;t keep the step closed for them.</p> : null}
        </div>
    );
}

const WIDTHS = pairs({ full: "Whole line", half: "Half", third: "A third" });
const FORMATS = pairs({ letters: "Letters only", digits: "Numbers only", pincode_in: "Indian PIN code", pan_in: "PAN", url: "Web address" });
function QuestionSettings({ form, field, stepId, groupId }: { form: PortalForm; field: PortalField; stepId: string; groupId: string | null }) {
    const { readOnly, packKey, setUi } = useBuilderBase(), { options } = useBuilderExtras(), change = useFormEdit(form.id);
    const set = (next: Partial<PortalField>, group = Object.keys(next).join()) => change((now) => changeField(now, field.id, next), `${field.id}.${group}`);
    const group = groupId ? findField(form, groupId)?.field : null, siblings = group?.type === "repeat" ? group.fields : allFields(form), asks = !NO_ANSWER_TYPES.has(field.type);
    const targets: MapTarget[] = [...packOf(packKey).mapTargets, ...(options?.leadFields ?? []).map((entry) => ({ key: entry.key.startsWith("lead.") ? entry.key : `lead.custom.${entry.key}`, label: entry.label, group: "Lead" })), ...recordTargets(packKey, options?.recordFields?.[packOf(packKey).record] ?? [])];
    const fitting = groupId ? [] : targetsFor(targets, field.type, form.purpose);
    const documents = [...new Map((options?.programmes ?? []).flatMap((programme) => programme.documents ?? []).filter((entry) => entry.id).map((entry) => [entry.id, entry.name])).entries()].map(([value, label]) => ({ value, label }));
    // The short name follows the words only while a new question is written for the first time: later there may be answers under it.
    const [isNew] = useState(() => /^New question/.test(field.label));
    const setLabel = (label: string) => set({ label, ...(isNew ? { key: keyFor(label, siblings.filter((entry) => entry.id !== field.id).map((entry) => entry.key)) } : {}) }, "label");
    const setType = (type: string | undefined) => { if (!type || type === field.type) return; set({ type, options: CHOICE_TYPES.has(type as FieldType) ? field.options ?? FIRST_OPTIONS : undefined, mapTo: field.mapTo && targetsFor(targets, type as FieldType, form.purpose).some((target) => target.key === field.mapTo) ? field.mapTo : undefined, format: undefined, accept: type === "file" ? ["pdf", "jpg", "png"] : undefined, maxFiles: type === "file" ? 1 : undefined, documentTypeId: undefined, dateRule: undefined, minAge: undefined } as Partial<PortalField>, "type"); };
    const types = (Object.keys(FIELD_TYPES) as FieldType[]).filter((type) => type === field.type || (type !== "repeat" && field.type !== "repeat" && typeFits(type, form, packKey, !!groupId)));
    const words = field.type === "text" || field.type === "textarea";
    return (
        <>
            <PanelTop title={asks ? "Question" : "Text"} action={readOnly ? undefined : (
                <span className="flex">
                    <Button type="button" size="icon-xs" variant="ghost" aria-label={`Move ${field.label} up`} title="Move up" onClick={() => change((now) => stepField(now, field.id, -1))}><ArrowUp /></Button><Button type="button" size="icon-xs" variant="ghost" aria-label={`Move ${field.label} down`} title="Move down" onClick={() => change((now) => stepField(now, field.id, 1))}><ArrowDown /></Button>
                    <Button type="button" size="icon-xs" variant="ghost" aria-label="Make a copy" title="Make a copy" onClick={() => { const place = findField(form, field.id)!, made = { ...field, id: newId(), key: keyFor(field.label, siblings.map((entry) => entry.key)), mapTo: undefined, ...(field.type === "repeat" ? { fields: field.fields.map((part) => ({ ...part, id: newId() })) } : {}) } as PortalField; delete made.mapTo; change((now) => insertField(now, made, { stepId, groupId, index: place.index + 1 })); setUi({ fieldId: made.id }); }}><CopyPlus /></Button>
                    <Button type="button" size="icon-xs" variant="ghost" aria-label={`Delete ${field.label}`} disabled={group?.type === "repeat" && group.fields.length === 1} onClick={() => { change((now) => removeField(now, field.id)); setUi({ fieldId: null }); }}><Trash2 /></Button>
                </span>
            )} />
            <div className="space-y-3 border-b p-3">
                <TextControl label={asks ? "Question" : "Words"} value={field.label} long={field.type === "consent" || field.type === "paragraph"} max={300} check={needed} onChange={setLabel} disabled={readOnly} />
                <ChoiceControl label="Kind" value={field.type} choices={types.map((type) => ({ value: type, label: FIELD_TYPES[type] }))} onChange={setType} disabled={readOnly || field.type === "repeat"} />
                {asks ? <SwitchControl label="Has to be answered" value={field.required} onChange={(required) => set({ required })} disabled={readOnly} /> : null}
                {asks ? <TextControl label="Help under it" value={field.help ?? ""} max={600} onChange={(text) => set({ help: text.trim() ? text : undefined })} disabled={readOnly} /> : null}
                {["text", "textarea", "email", "phone", "number", "select"].includes(field.type) ? <TextControl label="Grey words in the empty box" value={field.placeholder ?? ""} max={200} onChange={(text) => set({ placeholder: text.trim() ? text : undefined })} disabled={readOnly} /> : null}
                <ChoiceControl label="Width" value={field.width} choices={WIDTHS} onChange={(width) => width && set({ width: width as "full" })} disabled={readOnly} />
            </div>
            {CHOICE_TYPES.has(field.type) ? <Group title="Choices"><ChoicesEditor field={field} onChange={(next, group) => set({ options: next }, group)} disabled={readOnly} /></Group> : null}
            {field.type === "repeat" ? <Group title="Group">
                <TextControl label="Name of one entry" value={field.itemLabel ?? ""} placeholder="Such as School" max={80} onChange={(text) => set({ itemLabel: text.trim() ? text : undefined })} disabled={readOnly} />
                <NumberControl label="At least" value={field.minItems} optional={false} min={0} max={20} whole onChange={(minItems) => set({ minItems })} disabled={readOnly} inline /><NumberControl label="At most" value={field.maxItems} optional={false} min={1} max={20} whole onChange={(maxItems) => set({ maxItems })} disabled={readOnly} inline />
            </Group> : null}
            {words || field.type === "number" || field.type === "date" || field.type === "file" ? <Group title="What is accepted" open={field.type === "file"}>
                {words ? <><ChoiceControl label="Written as" value={field.format} none="Anything" choices={FORMATS} onChange={(format) => set({ format: format as PortalField["format"] })} disabled={readOnly} /><NumberControl label="Fewest letters" value={field.minLength} min={0} max={10000} whole onChange={(minLength) => set({ minLength })} disabled={readOnly} inline /><NumberControl label="Most letters" value={field.maxLength} min={1} max={10000} whole onChange={(maxLength) => set({ maxLength })} disabled={readOnly} inline /></> : null}
                {field.type === "number" ? <><NumberControl label="Smallest" value={field.min} onChange={(min) => set({ min })} disabled={readOnly} inline /><NumberControl label="Largest" value={field.max} onChange={(max) => set({ max })} disabled={readOnly} inline /></> : null}
                {field.type === "date" ? <><ChoiceControl label="Day" value={field.dateRule === "any" ? undefined : field.dateRule} none="Any day" choices={pairs({ past: "In the past", future: "Today or later" })} onChange={(dateRule) => set({ dateRule: dateRule as PortalField["dateRule"] })} disabled={readOnly} /><NumberControl label="Youngest age" help="For a date of birth" unit="years" value={field.minAge} min={1} max={120} whole onChange={(minAge) => set({ minAge })} disabled={readOnly} inline /></> : null}
                {field.type === "file" ? <>
                    <fieldset disabled={readOnly} className="space-y-1"><legend className="mb-1 text-xs font-medium">Kinds of file</legend>{(Object.keys(UPLOAD_TYPES) as Array<keyof typeof UPLOAD_TYPES>).map((type) => { const chosen = field.accept ?? ["pdf", "jpg", "png"], on = chosen.includes(type); return <label key={type} className="flex h-7 items-center gap-2 text-xs"><Checkbox checked={on} disabled={on && chosen.length === 1} onCheckedChange={(next) => set({ accept: (Object.keys(UPLOAD_TYPES) as typeof chosen).filter((entry) => entry === type ? next === true : chosen.includes(entry)) })} />{type.toUpperCase()}</label>; })}</fieldset>
                    <NumberControl label="Most files" value={field.maxFiles ?? 1} optional={false} min={1} max={10} whole onChange={(maxFiles) => set({ maxFiles })} disabled={readOnly} inline />
                    {documents.length || field.documentTypeId ? <ChoiceControl label="Counts for this document" help="The document of the programme's list it belongs to. For another programme, the document with the same name" value={field.documentTypeId} none="A document of its own" choices={documents} onChange={(documentTypeId) => set({ documentTypeId })} disabled={readOnly} /> : null}
                </> : null}
            </Group> : null}
            {fitting.length || field.mapTo ? <Group title="In the CRM">
                <ChoiceControl label="The answer goes to" help="It is always kept with what was sent in as well" value={field.mapTo} none="Only kept with what was sent in" choices={fitting.map((target) => ({ value: target.key, label: `${target.group}: ${target.label}` }))} onChange={(mapTo) => set({ mapTo })} disabled={readOnly} />
            </Group> : null}
            {groupId ? null : <Group title="When it is asked" open={!!field.showIf}><ConditionEditor form={form} ownKeys={[field.key]} value={field.showIf} onChange={(showIf) => set({ showIf })} /></Group>}
            {asks ? <Group title="Short name" open={false}><TextControl label="Short name" help="Used in exports. Answers that were given already stay under the old name." value={field.key} max={60} mono onChange={(key) => set({ key })} check={(key) => !FIELD_KEY.test(key) ? "Start with a small letter; letters, numbers and _ only" : siblings.some((entry) => entry.id !== field.id && entry.key === key) ? "Another question has this short name" : null} disabled={readOnly} /></Group> : null}
        </>
    );
}

function ChoicesEditor({ field, onChange, disabled }: { field: PortalField; onChange: (options: NonNullable<PortalField["options"]>, group: string) => void; disabled: boolean }) {
    const list = field.options ?? [], kept = keptOptions(list), [pasting, setPasting] = useState<string | null>(null), added = pasting === null ? 0 : readChoices(pasting, kept).length - kept.length;
    return (
        <div className="space-y-1.5">
            {list.map((option, at) => (
                <div key={at} className="flex items-start gap-1">
                    <div className="min-w-0 flex-1"><TextControl label={`Choice ${at + 1}`} quiet value={option.label} max={200} check={needed} onChange={(label) => onChange(list.map((entry, index) => index === at ? { ...entry, label } : entry), `options.${at}`)} disabled={disabled} /></div>
                    <Button type="button" size="icon-xs" variant="ghost" disabled={disabled || !at} aria-label={`Move ${option.label} up`} title="Move up" onClick={() => onChange(swapped(list, at, -1), "")}><ArrowUp /></Button>
                    <Button type="button" size="icon-xs" variant="ghost" disabled={disabled || list.length === 1} aria-label={`Delete ${option.label}`} onClick={() => onChange(list.filter((_, index) => index !== at), "")}><Trash2 /></Button>
                </div>
            ))}
            <div className="flex gap-1"><Button type="button" size="xs" variant="outline" disabled={disabled || list.length >= 300} onClick={() => { let at = list.length + 1; while (list.some((entry) => entry.value === `choice-${at}`)) at += 1; onChange([...list, { value: `choice-${at}`, label: `Choice ${at}` }], ""); }}><Plus />Add choice</Button><Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => setPasting("")}>Paste many</Button></div>
            {pasting !== null ? (
                <StandardDialog open onClose={() => setPasting(null)} maxWidth="xs" title="Paste choices" subtitle="One on each line, or a column copied from a sheet" actions={<><Button type="button" variant="outline" onClick={() => setPasting(null)}>Cancel</Button><Button type="button" disabled={!added} onClick={() => { onChange(readChoices(pasting, kept), ""); setPasting(null); }}>{added ? `Add ${added} choice${added === 1 ? "" : "s"}` : "Add choices"}</Button></>}>
                    <TextControl label="Choices" value={pasting} long rows={10} onChange={setPasting} help="A choice that is there already is left out. To keep a code in the CRM and show words, write: code | words" />
                </StandardDialog>
            ) : null}
        </div>
    );
}

const RULES = pairs({ equals: "is", not_equals: "is not", contains: "has in it", filled: "is answered", empty: "is not answered", greater: "is more than", less: "is less than" });
function ConditionEditor({ form, ownKeys, value, onChange }: { form: PortalForm; ownKeys: string[]; value: FormCondition | undefined; onChange: (value: FormCondition | undefined) => void }) {
    const { readOnly } = useBuilderBase(), others = allFields(form).filter((field) => !ownKeys.includes(field.key) && !NO_ANSWER_TYPES.has(field.type) && field.type !== "file" && field.type !== "repeat");
    const start = (): FormRule => ({ field: others[0].key, is: "filled" }), rules = value?.rules ?? [];
    const put = (next: FormRule[]) => onChange(next.length ? { match: value?.match ?? "all", rules: next } : undefined);
    if (!others.length && !value) return <p className="text-xs text-muted-foreground">Always. It can depend on another question once there is one.</p>;
    return (
        <div className="space-y-2">
            {!value ? <p className="text-xs text-muted-foreground">Always asked.</p> : null}
            {rules.length > 1 ? <ChoiceControl label="Asked when" value={value!.match} choices={pairs({ all: "All of these are true", any: "One of these is true" })} onChange={(match) => match && onChange({ ...value!, match: match as "all" })} disabled={readOnly} /> : null}
            {rules.map((rule, at) => {
                const field = others.find((entry) => entry.key === rule.field), set = (next: FormRule) => put(rules.map((entry, index) => index === at ? next : entry)), withValue = rule.is !== "filled" && rule.is !== "empty";
                return (
                    <div key={at} className="space-y-1.5 rounded-md border p-2">
                        <ChoiceControl label="Question" quiet value={rule.field} choices={others.map((entry) => ({ value: entry.key, label: entry.label }))} onChange={(key) => key && set({ field: key, is: "filled" })} disabled={readOnly} />
                        <div className="flex items-center gap-1"><div className="min-w-0 flex-1"><ChoiceControl label="Compare" quiet value={rule.is} choices={RULES} onChange={(is) => { if (!is) return; const { value: old, ...rest } = rule; set(is === "filled" || is === "empty" ? { ...rest, is: is as FormRule["is"] } : { ...rest, is: is as FormRule["is"], value: old ?? field?.options?.[0]?.value ?? (field?.type === "yesno" || field?.type === "consent" ? true : "") }); }} disabled={readOnly} /></div><Button type="button" size="icon-xs" variant="ghost" aria-label="Delete this condition" disabled={readOnly} onClick={() => put(rules.filter((_, index) => index !== at))}><Trash2 /></Button></div>
                        {!withValue ? null : field?.options ? <ChoiceControl label="Answer" quiet value={String(rule.value ?? "")} choices={field.options} onChange={(next) => next && set({ ...rule, value: next })} disabled={readOnly} />
                            : field?.type === "yesno" || field?.type === "consent" ? <ChoiceControl label="Answer" quiet value={String(rule.value ?? "")} choices={pairs({ true: "Yes", false: "No" })} onChange={(next) => set({ ...rule, value: next === "true" })} disabled={readOnly} />
                                : <TextControl label="Answer" quiet value={String(rule.value ?? "")} max={200} placeholder="Answer" onChange={(next) => set({ ...rule, value: next })} disabled={readOnly} />}
                    </div>
                );
            })}
            <Button type="button" size="xs" variant="outline" disabled={readOnly || !others.length || rules.length >= 10} onClick={() => put([...rules, start()])}><Plus />Add condition</Button>
        </div>
    );
}
