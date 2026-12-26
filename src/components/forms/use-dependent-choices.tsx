"use client";

import { useMemo, useState } from "react";
import { formChoicesFor, formClearedNotice, formQuestionsNotNeeded, settleDependentAnswers, type FormDependentChoices } from "@/lib/forms/dependent-choices";
import { formFieldOptions, type FormFieldLike, type FormLayout } from "@/lib/forms/form-schema";
import type { RecordForm } from "@/lib/forms/record-answers";
import { cn } from "@/lib/utils";

// Dependent dropdowns in a form a person fills in: the published form (PublicFormRenderer) and the
// form filled in inside the CRM (the Forms panel on a record, ContextualFormsPanel) both use this,
// so they behave the same. A dropdown or radio question whose CRM field depends on another question
// of the same form offers only the choices of that question's answer; it is emptied when that answer
// changes, with a line under it that a screen reader also hears once; saved or pre-filled answers
// are settled the same way when the form opens. A dependent question that has nothing to choose
// for its parent's answer is not needed: it says so in a line, loses its "required" mark, and the
// form can be sent without it (the server judges it with the same function).
//
// `choices` is what the server worked out for this form (publicFormDependentChoices): only this
// form's own questions, options and parent values. Without it nothing here does anything, so a
// form without such a pair behaves exactly as before. The server judges every submission again.
//
// `record` is given when the form is filled in on a record that already exists (lib/forms/record-answers.ts).
// The questions about that record then follow the record's own rules, as its edit window does: the
// record's stored parent value counts when the form doesn't ask it, a parent this person may not see
// filters nothing, a pair that already didn't fit is left alone until somebody changes it, and a
// question this person can't change is never required. Other questions of the form are unaffected.

type Values = Record<string, unknown>;
type Offered = ReturnType<typeof formChoicesFor>;

export type DependentChoices = {
    /** False for a form without a dependent question. */
    active: boolean;
    /** Dependent question id -> the options to offer now, and a line of help when the parent must be chosen first. */
    offeredById: Record<string, Offered>;
    /** The options to offer for a question: the filtered ones for a dependent question, all of its own otherwise. */
    optionsOf(field: FormFieldLike): Array<{ value: string; label: string }>;
    /** "Choose University first to see its choices.", or "Not needed: there are no choices for “Amity”.", when that is so. */
    helpOf(field: FormFieldLike): string | undefined;
    /** The questions that are skipped for the answers as they are: pass it to checkFormValues, and don't mark them required. */
    notNeeded: { has(id: string): boolean };
    /** "Course was cleared because University changed.", until the question is answered again. */
    noticeOf(field: FormFieldLike): string | undefined;
    /** The last notice, for a screen reader. */
    announcement: string;
    /** Answers loaded from a draft, a link or a record, without the dependent choices that don't belong to their parent's answer. */
    settle(values: Values): Values;
    /**
     * One answer changed. `next` is the state update to apply (it clears the choices that no longer
     * belong); `cleared` says which questions were emptied, so the caller can drop their error lines.
     */
    change(current: Values, id: string, value: unknown): { next: (previous: Values) => Values; cleared: Array<{ fieldId: string; causeId: string }> };
    /** Forget the notices (the draft was cleared). */
    forget(): void;
};

export function useDependentChoices(input: {
    layout: FormLayout;
    choices: FormDependentChoices | null | undefined;
    /** The form's answers by question id. */
    values: Values;
    /** The ids of the questions shown for these answers (formVisibility). */
    shown: { has(id: string): boolean };
    /** The record the form is filled in on, when there is one. */
    record?: RecordForm | null;
}): DependentChoices {
    const { layout, values, shown } = input;
    const record = input.record ?? null;
    const dependent = useMemo(() => {
        const entries = Object.entries(input.choices ?? {}).filter(([id]) => !record?.has(id));
        return entries.length ? Object.fromEntries(entries) : null;
    }, [input.choices, record]);
    const [notices, setNotices] = useState<Record<string, string>>({});
    const [announcement, setAnnouncement] = useState("");
    const fields = layout.fields;

    const offeredById = useMemo(() => {
        const offered: Record<string, Offered> = {};
        for (const id of Object.keys(dependent ?? {})) {
            const field = fields.find((item) => item.id === id);
            if (field) offered[id] = formChoicesFor(field, dependent, fields, shown, values);
        }
        for (const field of record ? fields : []) {
            const choicesOnRecord = record!.offered(field.id, values, shown);
            if (choicesOnRecord) offered[field.id] = choicesOnRecord;
        }
        return offered;
    }, [dependent, record, fields, shown, values]);

    // Questions with nothing to choose for the parent's answer, with the line that says so.
    const skipped = useMemo<Record<string, string>>(() => ({
        ...(dependent ? formQuestionsNotNeeded(layout, dependent, values, shown) : {}),
        ...(record ? record.notNeeded(values, shown) : {}),
    }), [dependent, record, layout, shown, values]);
    const notNeeded = useMemo(() => new Set([...Object.keys(skipped), ...(record?.locked ?? [])]), [skipped, record]);
    // The answers without the choices that no longer belong, by the form's own pairs and by the record's.
    const settled = (answers: Values) => {
        const form = settleDependentAnswers(layout, dependent, answers);
        const own = record?.settle(form.values);
        return own ? { values: own.values, cleared: [...form.cleared, ...own.cleared] } : form;
    };

    return {
        active: !!dependent || !!record,
        offeredById,
        optionsOf: (field) => offeredById[field.id]?.options ?? formFieldOptions(field),
        helpOf: (field) => skipped[field.id] ?? offeredById[field.id]?.help,
        notNeeded,
        noticeOf: (field) => notices[field.id],
        announcement,
        settle: (loaded) => settled(loaded).values,
        change(current, id, value) {
            if (!dependent && !record) return { next: (previous) => ({ ...previous, [id]: value }), cleared: [] };
            // A choice that no longer belongs to the new answer is cleared, and the person is told.
            const { cleared } = settled({ ...current, [id]: value });
            const labelOf = (fieldId: string) => fields.find((field) => field.id === fieldId)?.label;
            const told = cleared.map((item) => [item.fieldId, formClearedNotice(labelOf(item.fieldId), labelOf(item.causeId))] as const);
            setNotices((known) => {
                const next = { ...known };
                delete next[id];
                for (const [fieldId, notice] of told) next[fieldId] = notice;
                return next;
            });
            if (told.length) setAnnouncement(told.map(([, notice]) => notice).join(" "));
            return { next: (previous) => settled({ ...previous, [id]: value }).values, cleared };
        },
        forget: () => setNotices({}),
    };
}

/** Read out once by a screen reader when a choice is cleared. Nothing for a form without a dependent question. */
export function DependentChoicesStatus({ choices }: { choices: DependentChoices }) {
    return choices.active ? <p role="status" aria-live="polite" className="sr-only">{choices.announcement}</p> : null;
}

/** The id of a question's "choose … first" line, for aria-describedby; undefined when there is none. */
export function dependentHelpId(choices: DependentChoices, field: FormFieldLike, inputId: string = field.id) {
    return choices.helpOf(field) ? `${inputId}-choices` : undefined;
}

/**
 * The lines under a dependent question: which question to answer first, and that its answer was
 * cleared (until it is answered again). `inputId` is the id of the question's control.
 */
export function DependentChoiceLines({ choices, field, answered, inputId = field.id, className }: { choices: DependentChoices; field: FormFieldLike; answered: boolean; inputId?: string; className?: string }) {
    const help = choices.helpOf(field);
    const notice = answered ? undefined : choices.noticeOf(field);
    return (
        <>
            {help ? <p id={`${inputId}-choices`} className={cn("text-xs text-muted-foreground", className)}>{help}</p> : null}
            {notice ? <p className={cn("text-xs text-muted-foreground", className)}>{notice}</p> : null}
        </>
    );
}
