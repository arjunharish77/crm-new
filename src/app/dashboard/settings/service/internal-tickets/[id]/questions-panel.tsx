"use client";

import { useState } from "react";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical, Pencil, Plus, Trash2 } from "lucide-react";
import { FormField } from "@/components/common/form-field";
import { Section } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { QUESTION_TYPE_LABELS, QUESTION_TYPES, questionSchema, type QuestionType, type TicketQuestion } from "@/lib/internal-tickets/category";
import type { TicketSettings } from "@/lib/server/internal-tickets/categories";
import { cn } from "@/lib/utils";
import { differs, UnsavedGuard } from "../../../components/unsaved-guard";
import { newQuestionId, plainError, type FieldErrors } from "../category-draft";
import { ErrorLine, Notice, SwitchRow } from "../parts";
import type { PanelProps } from "./panels";

const MOST = 20;
const NOTHING = "-";

function QuestionRow({ question, leadLabel, error, onEdit, onRemove }: { question: TicketQuestion; leadLabel: string | null; error: string | null; onEdit: () => void; onRemove: () => void }) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: question.id });
    return (
        <TableRow ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={cn("bg-card", isDragging && "relative z-10 shadow-menu")}>
            <TableCell className="w-8 pr-0">
                <button type="button" aria-label={`Drag ${question.label}`} className="flex cursor-grab items-center rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" {...attributes} {...listeners}>
                    <GripVertical className="size-4" />
                </button>
            </TableCell>
            <TableCell className="w-full min-w-40 max-w-0">
                <span className="block truncate font-medium" title={question.label}>{question.label}</span>
                {error ? <ErrorLine>{error}</ErrorLine> : null}
            </TableCell>
            <TableCell title={question.options.join(", ") || undefined}>{QUESTION_TYPE_LABELS[question.type]}{question.type === "CHOICE" ? <span className="text-muted-foreground"> ({question.options.length})</span> : null}</TableCell>
            <TableCell>{question.required ? "Yes" : <span className="text-muted-foreground">No</span>}</TableCell>
            <TableCell>{leadLabel ?? <span className="text-muted-foreground">—</span>}</TableCell>
            <TableCell>
                <div className="flex justify-end gap-1">
                    <IconButton label={`Edit ${question.label}`} onClick={onEdit}><Pencil className="size-4" /></IconButton>
                    <IconButton label={`Remove ${question.label}`} onClick={onRemove}><Trash2 className="size-4" /></IconButton>
                </div>
            </TableCell>
        </TableRow>
    );
}

export function QuestionsPanel({ draft, change, clear, errors, settings, lost }: PanelProps) {
    const [editing, setEditing] = useState<TicketQuestion | "new" | null>(null);
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
    const { questions } = draft;
    const set = (next: TicketQuestion[]) => { change({ questions: next }); clear("config.questions"); };
    const move = ({ active, over }: DragEndEvent) => {
        if (!over || active.id === over.id) return;
        const at = (id: unknown) => questions.findIndex((question) => question.id === id);
        set(arrayMove(questions, at(active.id), at(over.id)));
    };
    const add = <Button type="button" variant="outline" size="sm" disabled={questions.length >= MOST} onClick={() => setEditing("new")}><Plus className="size-4" />Add question</Button>;
    return (
        <Section id="category-questions" title="Questions" className="pt-3 first:pt-3" description={`Asked when someone raises a ticket, ${MOST} at most. Tickets already raised keep their own.`} actions={add}>
            {lost.questions ? <Notice>A lead detail that filled in a question was deleted, so that question starts empty now.</Notice> : null}
            <ErrorLine>{errors["config.questions"]}</ErrorLine>
            {questions.length ? (
                <div className="overflow-hidden rounded-lg border">
                    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={move}>
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead className="w-8 pr-0"><span className="sr-only">Order</span></TableHead>
                                    <TableHead>Question</TableHead>
                                    <TableHead>Answer</TableHead>
                                    <TableHead>Compulsory</TableHead>
                                    <TableHead>Filled in from</TableHead>
                                    <TableHead><span className="sr-only">Actions</span></TableHead>
                                </TableRow>
                            </TableHeader>
                            <SortableContext items={questions.map((question) => question.id)} strategy={verticalListSortingStrategy}>
                                <TableBody autoPage={false}>
                                    {questions.map((question, index) => (
                                        <QuestionRow
                                            key={question.id}
                                            question={question}
                                            leadLabel={settings.leadFields.find((field) => field.key === question.leadField)?.label ?? null}
                                            error={Object.entries(errors).find(([path]) => path.startsWith(`config.questions.${index}.`))?.[1] ?? null}
                                            onEdit={() => setEditing(question)}
                                            onRemove={() => set(questions.filter((entry) => entry.id !== question.id))}
                                        />
                                    ))}
                                </TableBody>
                            </SortableContext>
                        </Table>
                    </DndContext>
                </div>
            ) : <p className="text-sm text-muted-foreground">No questions yet. Staff write a subject and a message, and nothing else is asked.</p>}
            {editing ? (
                <QuestionDialog
                    question={editing === "new" ? null : editing}
                    leadFields={settings.leadFields}
                    onClose={() => setEditing(null)}
                    onDone={(question) => {
                        set(editing === "new" ? [...questions, question] : questions.map((entry) => (entry.id === question.id ? question : entry)));
                        setEditing(null);
                    }}
                />
            ) : null}
        </Section>
    );
}

type QuestionDraft = { label: string; type: QuestionType; required: boolean; options: string; leadField: string | null };

function QuestionDialog({ question, leadFields, onClose, onDone }: { question: TicketQuestion | null; leadFields: TicketSettings["leadFields"]; onClose: () => void; onDone: (question: TicketQuestion) => void }) {
    const [opened] = useState<QuestionDraft>(() => ({ label: question?.label ?? "", type: question?.type ?? "TEXT", required: question?.required ?? false, options: question?.options.join("\n") ?? "", leadField: question?.leadField ?? null }));
    const [draft, setDraft] = useState(opened);
    const [errors, setErrors] = useState<FieldErrors>({});
    const change = (patch: Partial<QuestionDraft>) => { setDraft((current) => ({ ...current, ...patch })); setErrors({}); };
    const done = () => {
        const parsed = questionSchema.safeParse({
            id: question?.id ?? newQuestionId(), label: draft.label, type: draft.type, required: draft.required,
            options: draft.type === "CHOICE" ? draft.options.split("\n").map((option) => option.trim()).filter(Boolean) : [],
            leadField: draft.type === "FILE" ? null : draft.leadField,
        });
        if (parsed.success) return onDone(parsed.data);
        // One line for all choices: the box holds them together.
        setErrors(Object.fromEntries(parsed.error.issues.reverse().map((issue) => [String(issue.path[0]), plainError(`config.questions.0.${issue.path.map(String).join(".")}`, issue.message)])));
    };
    return (
        <StandardDialog
            open
            onClose={onClose}
            title={question ? "Edit question" : "Add question"}
            actions={<><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button type="submit" form="ticket-question">{question ? "Done" : "Add question"}</Button></>}
        >
            <UnsavedGuard dirty={differs(draft, opened)} />
            <form id="ticket-question" className="space-y-3" onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); done(); }}>
                <FormField id="question-label" label="Question" required error={errors.label}><Input value={draft.label} maxLength={200} autoFocus onChange={(event) => change({ label: event.target.value })} placeholder="Receipt number" /></FormField>
                <SelectField id="question-type" label="Answer" value={draft.type} onValueChange={(type) => change({ type: type as QuestionType })}>
                    {QUESTION_TYPES.map((type) => <SelectItem key={type} value={type}>{QUESTION_TYPE_LABELS[type]}</SelectItem>)}
                </SelectField>
                {draft.type === "CHOICE" ? (
                    <FormField id="question-options" label="Choices" required help="One on each line." error={errors.options}><Textarea rows={5} value={draft.options} onChange={(event) => change({ options: event.target.value })} /></FormField>
                ) : null}
                {draft.type === "FILE" ? null : (
                    <SelectField id="question-lead-field" label="Filled in from the lead" help="When the ticket is about a lead, the answer starts with this. It can be changed, and a detail someone's role hides isn't filled in for them." value={draft.leadField ?? NOTHING} onValueChange={(field) => change({ leadField: field === NOTHING ? null : field })}>
                        <SelectItem value={NOTHING}>Nothing</SelectItem>
                        {leadFields.map((field) => <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>)}
                    </SelectField>
                )}
                <SwitchRow id="question-required" label="Compulsory" help="A ticket can't be raised without an answer." checked={draft.required} onChange={(required) => change({ required })} />
            </form>
        </StandardDialog>
    );
}
