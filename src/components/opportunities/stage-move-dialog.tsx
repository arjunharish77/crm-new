"use client";

import React, { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { StandardDialog } from "@/components/common/standard-dialog";
import { DynamicField } from "@/components/forms/dynamic-field";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api";
import { formFieldType } from "@/lib/custom-field-types";
import { dependentOptions, optionFitsParent } from "@/lib/field-rules";
import { stageFieldMissing } from "@/lib/stage-rules";

type StageField = { key: string; label: string; type: string; custom: boolean; options: any[] | null; dependsOn: { parentKey: string; optionParents: Record<string, string[]> } | null };
type Questions = { fields: StageField[]; reasons: string[] };
type StageLike = { id: string; name?: string | null; label?: string | null; isClosed?: boolean; isWon?: boolean; rules?: { required: string[] } | null };
type OpportunityLike = { id: string; title?: string | null };
type Asking = Questions & { opportunity: OpportunityLike; stage: StageLike; resolve: (answer: StageMoveAnswer) => void };

/** "saved": moved, with what was asked. "plain": nothing to ask, the caller moves it. null: cancelled. */
export type StageMoveAnswer = "saved" | "plain" | null;

const stageName = (stage: StageLike) => stage.label || stage.name || "this stage";

/**
 * Asks what a stage needs before an opportunity moves there (an admin's stage rules, and why it was won or
 * lost) and saves it all in one go. Every screen that moves a stage goes through this.
 *
 *   const [stageMoveDialog, askStageMove] = useStageMove();
 *   const answer = await askStageMove(opportunity, stage);
 *   if (answer === null) return;                    // cancelled, or it couldn't be asked
 *   if (answer === "plain") await apiFetch(...);    // an ordinary open stage: the caller's own quick save
 */
export function useStageMove(): [React.ReactNode, (opportunity: OpportunityLike, stage: StageLike) => Promise<StageMoveAnswer>] {
    const [asking, setAsking] = useState<Asking | null>(null);
    const busy = useRef(false);

    const ask = useCallback(async (opportunity: OpportunityLike, stage: StageLike): Promise<StageMoveAnswer> => {
        if (!stage.isClosed && !stage.rules?.required.length) return "plain";
        if (busy.current) return null;
        busy.current = true;
        try {
            const questions = await apiFetch<Questions>(`/opportunities/${encodeURIComponent(opportunity.id)}/stage-move?stageId=${encodeURIComponent(stage.id)}`);
            if (!stage.isClosed && !questions.fields.length) return "plain";
            return await new Promise<StageMoveAnswer>((resolve) => setAsking({ ...questions, opportunity, stage, resolve }));
        } catch (error: any) {
            toast.error(error?.message || "Couldn't load what this stage asks for");
            return null;
        } finally {
            busy.current = false;
        }
    }, []);

    const finish = (answer: StageMoveAnswer) => { asking?.resolve(answer); setAsking(null); };
    return [asking ? <StageMoveDialog key={`${asking.opportunity.id}:${asking.stage.id}`} asking={asking} onFinish={finish} /> : null, ask];
}

function StageMoveDialog({ asking, onFinish }: { asking: Asking; onFinish: (answer: StageMoveAnswer) => void }) {
    const { opportunity, stage, fields, reasons } = asking;
    const [values, setValues] = useState<Record<string, unknown>>({});
    const [reason, setReason] = useState("");
    const [note, setNote] = useState("");
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [problem, setProblem] = useState("");
    const [saving, setSaving] = useState(false);
    const name = stageName(stage);
    // Without a list to choose from, the reason is written in the person's own words.
    const ownWords = !!stage.isClosed && !reasons.length;
    const why = stage.isWon ? "What won it?" : "Why was it lost?";

    const change = (field: StageField, value: unknown) => {
        setValues((current) => {
            const next = { ...current, [field.key]: value };
            // A choice that no longer belongs to what it depends on is emptied.
            for (const child of fields) {
                if (child.dependsOn?.parentKey === field.key && !stageFieldMissing(child.type, next[child.key]) && !optionFitsParent(child.dependsOn, next[child.key], value)) delete next[child.key];
            }
            return next;
        });
        setErrors((current) => ({ ...current, [field.key]: "" }));
    };

    const save = async (event: React.FormEvent) => {
        event.preventDefault();
        if (saving) return;
        const missing: Record<string, string> = {};
        for (const field of fields) if (stageFieldMissing(field.type, values[field.key])) missing[field.key] = formFieldType(field.type) === "BOOLEAN" ? `Tick this before it moves to ${name}` : "Fill this in";
        if (reasons.length && !reason) missing.stageId = "Choose a reason";
        if (ownWords && !note.trim()) missing.note = "Write a short reason";
        setErrors(missing);
        setProblem("");
        if (Object.keys(missing).length) return;
        const customFields = Object.fromEntries(fields.filter((field) => field.custom).map((field) => [field.key, values[field.key]]));
        setSaving(true);
        try {
            await apiFetch(`/opportunities/${encodeURIComponent(opportunity.id)}`, {
                method: "PATCH",
                body: JSON.stringify({
                    stageId: stage.id,
                    ...(reason ? { stageChangeReason: reason } : {}),
                    ...(note.trim() ? { stageChangeNote: note.trim() } : {}),
                    ...Object.fromEntries(fields.filter((field) => !field.custom).map((field) => [field.key, field.type === "NUMBER" ? Number(values[field.key]) : values[field.key]])),
                    ...(Object.keys(customFields).length ? { customFields } : {}),
                }),
            });
            onFinish("saved");
        } catch (error: any) {
            const refused: Record<string, string> = error?.body?.fieldErrors ?? {};
            const here = Object.fromEntries(Object.entries(refused).filter(([key]) => fields.some((field) => field.key === key) || (key === "stageId" && reasons.length)));
            setErrors(here);
            // What isn't about a field of this window is said under all of them.
            if (Object.keys(here).length < Math.max(1, Object.keys(refused).length)) setProblem(error?.message || "The stage couldn't be changed.");
            setSaving(false);
        }
    };

    return (
        <StandardDialog
            open
            onClose={() => { if (!saving) onFinish(null); }}
            title={stage.isClosed ? `Mark as ${name}` : `Move to ${name}`}
            subtitle={opportunity.title ?? undefined}
            maxWidth="xs"
            actions={<>
                <Button variant="outline" onClick={() => onFinish(null)} disabled={saving}>Cancel</Button>
                <Button type="submit" form="stage-move-form" isLoading={saving}>{stage.isClosed ? `Mark as ${name}` : "Move"}</Button>
            </>}
        >
            <UnsavedGuard dirty={Object.keys(values).length > 0 || !!reason || !!note.trim()} pending={saving} />
            <form id="stage-move-form" onSubmit={save} className="space-y-3 pb-1" noValidate>
                {fields.length ? <p className="text-sm text-muted-foreground">{fields.length === 1 ? "This stage needs one more detail." : `This stage needs ${fields.length} more details.`}</p> : null}
                {fields.map((field) => {
                    const waiting = field.dependsOn && stageFieldMissing("TEXT", values[field.dependsOn.parentKey]) ? fields.find((item) => item.key === field.dependsOn!.parentKey) : null;
                    return (
                        <DynamicField
                            key={field.key}
                            field={{ ...field, type: ["PHONE", "EMAIL"].includes(field.type.toUpperCase()) ? field.type.toUpperCase() : formFieldType(field.type), required: true, options: field.dependsOn ? dependentOptions(field.options, field.dependsOn, values[field.dependsOn.parentKey]) : field.options ?? [] } as any}
                            value={values[field.key]}
                            onChange={(value) => change(field, value)}
                            error={errors[field.key] || undefined}
                            helperText={waiting ? `Choose ${waiting.label} first.` : undefined}
                        />
                    );
                })}
                {reasons.length ? (
                    <div className="space-y-1.5">
                        <Label htmlFor="stage-move-reason">{why} *</Label>
                        <Select value={reason} onValueChange={(value) => { setReason(value); setErrors((current) => ({ ...current, stageId: "" })); }}>
                            <SelectTrigger id="stage-move-reason" className="w-full" aria-invalid={!!errors.stageId} aria-describedby={errors.stageId ? "stage-move-reason-error" : undefined}><SelectValue placeholder="Choose a reason" /></SelectTrigger>
                            <SelectContent>{reasons.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectContent>
                        </Select>
                        {errors.stageId ? <p id="stage-move-reason-error" className="text-xs text-destructive">{errors.stageId}</p> : null}
                    </div>
                ) : null}
                {stage.isClosed ? (
                    <div className="space-y-1.5">
                        <Label htmlFor="stage-move-note">{ownWords ? `${why} *` : "Note (optional)"}</Label>
                        <Textarea id="stage-move-note" rows={2} maxLength={1000} value={note} aria-invalid={!!errors.note} aria-describedby={errors.note ? "stage-move-note-error" : undefined}
                            onChange={(event) => { setNote(event.target.value); setErrors((current) => ({ ...current, note: "" })); }} />
                        {errors.note ? <p id="stage-move-note-error" className="text-xs text-destructive">{errors.note}</p> : null}
                    </div>
                ) : null}
                {problem ? <p role="alert" className="break-words text-sm text-destructive">{problem}</p> : null}
            </form>
        </StandardDialog>
    );
}
