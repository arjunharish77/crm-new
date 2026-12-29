"use client";

import { useEffect, useRef } from "react";
import { TicketFileButton, TicketFileChips, useTicketFiles } from "@/components/internal-tickets/ticket-files";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { TicketQuestion } from "@/lib/internal-tickets/category";
import type { TicketFile } from "@/lib/internal-tickets/types";

/** Text, numbers and dates as typed, yes or no as true or false, files as a list of ids. */
export type AnswerValue = string | number | boolean | string[] | null;
export type AnswerValues = Record<string, AnswerValue>;

const NOT_ANSWERED = "__none__";

// A category's own questions, in the "Raise ticket" window and when a rejected ticket is sent again.
export function QuestionFields({ questions, values, onChange, errors = {}, attached = {}, onUploading, idPrefix = "ticket-question" }: {
    questions: readonly TicketQuestion[];
    values: AnswerValues;
    onChange: (questionId: string, value: AnswerValue) => void;
    /** The server's words by "answers.<question id>". */
    errors?: Record<string, string>;
    /** Files already in the ticket for a question (sending again): they stay. */
    attached?: Record<string, TicketFile[]>;
    onUploading?: (questionId: string, uploading: boolean) => void;
    idPrefix?: string;
}) {
    return questions.map((question) => {
        const id = `${idPrefix}-${question.id}`;
        const error = errors[`answers.${question.id}`];
        const value = values[question.id];
        const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
        const field = { id, "aria-invalid": error ? true : undefined, "aria-describedby": error ? `${id}-error` : undefined, "aria-required": question.required || undefined } as const;
        return (
            <div key={question.id} className="min-w-0 space-y-1.5">
                <Label htmlFor={id} className="[overflow-wrap:anywhere]">{question.label}{question.required ? <span className="text-destructive" aria-hidden> *</span> : null}</Label>
                {question.type === "TEXT" ? <Textarea {...field} rows={1} className="min-h-8 py-1.5" value={text} maxLength={2000} onChange={(event) => onChange(question.id, event.target.value)} />
                    : question.type === "NUMBER" ? <Input {...field} inputMode="decimal" value={text} onChange={(event) => onChange(question.id, event.target.value)} />
                    : question.type === "DATE" ? <Input {...field} type="date" value={text} onChange={(event) => onChange(question.id, event.target.value)} />
                    : question.type === "FILE" ? <FileAnswer {...field} questionId={question.id} attached={attached[question.id]} onIds={(ids) => onChange(question.id, ids)} onUploading={onUploading} />
                    : (
                        <Select
                            value={typeof value === "boolean" ? (value ? "yes" : "no") : text || NOT_ANSWERED}
                            onValueChange={(next) => onChange(question.id, next === NOT_ANSWERED ? null : question.type === "YES_NO" ? next === "yes" : next)}
                        >
                            <SelectTrigger {...field} className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value={NOT_ANSWERED}><span className="text-muted-foreground">Choose</span></SelectItem>
                                {question.type === "YES_NO" ? <><SelectItem value="yes">Yes</SelectItem><SelectItem value="no">No</SelectItem></> : question.options.map((option) => <SelectItem key={option} value={option}>{option}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    )}
                {error ? <p id={`${id}-error`} className="text-xs text-destructive">{error}</p> : null}
            </div>
        );
    });
}

function FileAnswer({ questionId, attached = [], onIds, onUploading, id, ...field }: { questionId: string; attached?: TicketFile[]; onIds: (ids: string[]) => void; onUploading?: (questionId: string, uploading: boolean) => void; id: string; "aria-invalid"?: true; "aria-describedby"?: string }) {
    const { files, add, remove, ids, uploading } = useTicketFiles();
    const latest = useRef({ onIds, onUploading });
    useEffect(() => { latest.current = { onIds, onUploading }; });
    const key = ids.join("|");
    useEffect(() => { latest.current.onIds(key ? key.split("|") : []); }, [key]);
    useEffect(() => { latest.current.onUploading?.(questionId, uploading); return () => latest.current.onUploading?.(questionId, false); }, [questionId, uploading]);
    return (
        <div id={id} role="group" tabIndex={-1} aria-describedby={field["aria-describedby"]} className="flex min-h-8 min-w-0 flex-wrap items-center gap-1.5 rounded-lg border bg-background px-1 py-0.5">
            <TicketFileButton onFiles={(chosen) => void add(chosen)} />
            {!files.length && !attached.length ? <span className="text-sm text-muted-foreground">No file yet</span> : null}
            <TicketFileChips files={attached} />
            <TicketFileChips files={files} onRemove={remove} />
        </div>
    );
}
