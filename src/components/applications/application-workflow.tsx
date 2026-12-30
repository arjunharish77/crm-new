"use client";
import { DocumentActions } from "./document-actions";
import { useEffect, useMemo, useState, useRef } from "react";
import { useAuth } from "@/providers/auth-provider";
import { useRetainedEditorDraft } from "@/providers/editor-draft-provider";
import { canUseApplications } from "@/lib/application-access";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ErrorState } from "@/components/common/error-state";
import { ApplicationSelect, applicationErrorMessage } from "./fields";
import { ApplicationFieldInputs, filledValues, useApplicationFieldCheck, type ApplicationFormField } from "./application-field-inputs";
import { useConfirm } from "@/components/common/dialogs-provider";

// The checklist and the stages come from one read, shown as two cards the page places itself
// (owner, 24 Dec 2026: use the width, less scrolling). `reload` asks again; `setData` takes the
// answer of a save.
export type ApplicationWorkflowState = { data: any; setData: (update: (current: any) => any) => void; error: string; reload: () => void };

export function useApplicationWorkflow(applicationId: string, stageId: string): ApplicationWorkflowState {
    const [data, setData] = useState<any>(null);
    const [error, setError] = useState("");
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        setError("");
        apiFetch(`/applications/${applicationId}/workflow`, { signal: controller.signal })
            .then((value) => {
                if (!controller.signal.aborted) setData(value);
            })
            .catch((e) => {
                if (!controller.signal.aborted) setError(applicationErrorMessage(e));
            });
        return () => controller.abort();
    }, [applicationId, stageId, attempt]);
    return { data, setData, error, reload: () => setAttempt((n) => n + 1) };
}

const DOCUMENT_STATUS: Record<string, { label: string; tone: "warning" | "info" | "success" | "danger" }> = {
    MISSING: { label: "Missing document", tone: "warning" },
    PENDING: { label: "Awaiting verification", tone: "info" },
    VERIFIED: { label: "Verified", tone: "success" },
    REJECTED: { label: "Rejected", tone: "danger" },
    EXPIRED: { label: "Expired", tone: "danger" },
};

export function DocumentChecklist({ applicationId, workflow }: { applicationId: string; workflow: ApplicationWorkflowState }) {
    const { data, setData, error, reload } = workflow;
    const [reminderPending, setReminderPending] = useState(false),
        [reminderError, setReminderError] = useState("");
    const reminderSaving = useRef(false);
    const toggleReminder = async () => {
        if (reminderSaving.current || !data) return;
        reminderSaving.current = true;
        setReminderPending(true);
        setReminderError("");
        try {
            const reminder = await apiFetch(`/applications/${applicationId}/reminders`, {
                method: "PUT",
                body: JSON.stringify({ enabled: !data.reminder?.enabled }),
            });
            setData((current: any) => ({ ...current, reminder }));
        } catch (error) {
            setReminderError(applicationErrorMessage(error));
        } finally {
            reminderSaving.current = false;
            setReminderPending(false);
        }
    };
    return (
        <Card className="min-w-0 gap-3 p-4">
            <div className="space-y-1">
                <h2 className="font-semibold">Document checklist</h2>
                <p className="text-xs text-muted-foreground">
                    Active requirements for this program. The latest document determines each status. Upload a document or replacement, then
                    review it before entering a stage that requires verification.
                </p>
            </div>
            {error ? (
                <ErrorState description={error} onRetry={reload} />
            ) : !data ? (
                <p role="status">Loading checklist…</p>
            ) : !data.checklist.length ? (
                <p className="text-sm">No active checklist items. Configure requirements in Settings → Catalog.</p>
            ) : (
                <ul className="divide-y rounded-md border">
                    {data.checklist.map((item: any) => {
                        const status = DOCUMENT_STATUS[item.status] ?? DOCUMENT_STATUS.PENDING;
                        return (
                            <li key={item.id} className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2 px-3 py-2">
                                <div className="min-w-0 flex-1 basis-64 space-y-0.5">
                                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                        <span className="min-w-0 break-words text-sm font-medium">{item.name}</span>
                                        <Badge tone={status.tone}>{status.label}</Badge>
                                        <span className="text-xs text-muted-foreground">{item.isRequired ? "Required" : "Optional"}</span>
                                    </p>
                                    {item.description && <p className="break-words text-xs text-muted-foreground">{item.description}</p>}
                                    {item.filename && <p className="break-words text-xs">File: {item.filename}</p>}
                                    {item.rejectionReason && <p className="break-words text-xs">Review feedback: {item.rejectionReason}</p>}
                                    {item.comments && <p className="break-words text-xs">Comments: {item.comments}</p>}
                                    {item.expiryDate || item.reviewerName ? (
                                        <p className="break-words text-xs text-muted-foreground">
                                            {[item.expiryDate ? `Expiry: ${String(item.expiryDate).slice(0, 10)}` : "", item.reviewerName ? `Reviewer: ${item.reviewerName}` : ""].filter(Boolean).join(" · ")}
                                        </p>
                                    ) : null}
                                </div>
                                <DocumentActions applicationId={applicationId} item={item} onChanged={reload} />
                            </li>
                        );
                    })}
                </ul>
            )}
            {data?.canManageReminder && (
                <div className="min-w-0 space-y-1 border-t pt-3">
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                            <h3 className="text-sm font-medium">Daily document reminders</h3>
                            <p role="status" className="text-sm text-muted-foreground">
                                {data.reminder?.enabled ? "Reminders are on." : "Reminders are off."}
                            </p>
                        </div>
                        <Button
                            variant="outline"
                            size="sm"
                            className="h-auto min-h-8 max-md:min-h-10 max-w-full whitespace-normal"
                            disabled={reminderPending}
                            onClick={toggleReminder}
                        >
                            {reminderPending ? "Saving…" : data.reminder?.enabled ? "Turn off reminders" : "Enable daily reminders"}
                        </Button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                        Remind me in the notification bell when required documents need attention. The first check is after 24 hours.
                        Closed or won applications are skipped. Application notification preferences apply.
                    </p>
                    {reminderError && (
                        <p role="alert" className="break-words text-sm text-destructive">
                            {reminderError}
                        </p>
                    )}
                </div>
            )}
        </Card>
    );
}

export function ChangeStage({
    applicationId,
    stageId,
    programId,
    values,
    workflow,
    onChanged,
}: {
    applicationId: string;
    stageId: string;
    programId: string;
    /** The application's own fields as they are now. */
    values: Record<string, unknown>;
    workflow: ApplicationWorkflowState;
    onChanged: () => void;
}) {
    const confirmAction = useConfirm();
    const { user } = useAuth();
    const { data, error } = workflow;
    const { draft, update, current } = useRetainedEditorDraft(`application:stage:${applicationId}`);
    const form = draft.values?.form ?? { stageId: "", reason: "", expectedStageId: stageId };
    const change = (patch: Record<string, string>) => update({ values: { ...current().values, form: { ...form, ...patch } }, dirty: true, error: "" });
    const target = data?.stages.find((s: any) => s.id === form.stageId);
    // What the stage asks for and the application doesn't have yet is filled in here, and saved with the change.
    const asked: Array<{ key: string; label: string }> = useMemo(() => target?.asksFor ?? [], [target]);
    const askedFields: ApplicationFormField[] = useMemo(() => asked.flatMap(({ key }) => (data?.fields ?? []).filter((field: ApplicationFormField) => field.key === key && !field.readOnly)), [asked, data]);
    const outOfReach = asked.filter(({ key }) => !askedFields.some((field) => field.key === key));
    const must = useMemo(() => new Set(askedFields.map((field) => field.key)), [askedFields]);
    const { check } = useApplicationFieldCheck(askedFields, must, programId);
    const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
    const filled: Record<string, unknown> = draft.values?.own ?? {};
    const save = async () => {
        if (current().pending) return;
        const own = filledValues(askedFields, filled), wrong = check(own, values);
        setFieldErrors(wrong);
        if (Object.keys(wrong).length) return;
        update({ pending: true, error: "" });
        try {
            await apiFetch(`/applications/${applicationId}/stage`, { method: "POST", body: JSON.stringify({ ...form, ...(Object.keys(own).length ? { customFields: own } : {}) }) });
            update({ values: null, dirty: false, savedValues: { stageChanged: true } });
            onChanged();
        } catch (e) {
            update({ error: applicationErrorMessage(e) });
        } finally {
            update({ pending: false });
        }
    };
    const restart = async () => {
        if (current().pending) return;
        if (
            current().dirty &&
            !(await confirmAction({
                title: "Discard stage change?",
                description: "Your unsaved stage change will be lost and the application refreshed.",
                confirmLabel: "Discard and refresh",
                destructive: true,
            }))
        )
            return;
        update({ values: null, dirty: false, error: "" });
        onChanged();
    };
    const canUpdate = canUseApplications(user, "update");
    return (
        <Card className="min-w-0 gap-3 p-4">
            <div className="space-y-1">
                <h2 className="font-semibold">Change stage</h2>
                <p className="text-xs text-muted-foreground">
                    Every change requires a reason and is recorded in history. Closing, marking won or reopening requires Applications
                    manage permission. A stage change does not create an enrollment.
                </p>
            </div>
            {!canUpdate ? (
                <p className="text-sm">You need Applications update permission to change the stage.</p>
            ) : (
                <fieldset disabled={draft.pending} className="min-w-0 space-y-3">
                    <ApplicationSelect
                        id="application-next-stage"
                        label="Next stage"
                        value={form.stageId}
                        onChange={(value) => change({ stageId: value })}
                        disabled={!data || !!error}
                        items={(data?.stages ?? []).filter((s: any) => s.id !== stageId).map((s: any) => ({ id: s.id, name: s.name }))}
                    />
                    {target?.requiresEligibility && (
                        <p className="text-sm">
                            This stage requires all saved eligibility checks to be met. Missing information, manual-review conditions or
                            no configured rules block entry.
                        </p>
                    )}
                    {target?.requiresVerifiedDocuments && (
                        <p className="text-sm">This stage requires all required documents to be verified and unexpired.</p>
                    )}
                    {askedFields.length ? (
                        <div className="space-y-2 rounded-lg border p-3">
                            <p className="text-sm">This stage needs {askedFields.length === 1 ? "this field" : "these fields"}:</p>
                            <ApplicationFieldInputs columns={1} fields={askedFields} must={must} values={filled} current={values} errors={fieldErrors} programId={programId} onChange={(next) => update({ values: { ...current().values, form, own: next }, dirty: true, error: "" })} />
                        </div>
                    ) : null}
                    {outOfReach.length ? <p className="text-sm">This stage also needs {outOfReach.map((field) => field.label).join(", ")}, which you can&apos;t change. Ask an admin or a colleague to fill {outOfReach.length === 1 ? "it" : "them"} in.</p> : null}
                    <div className="space-y-1">
                        <Label htmlFor="application-stage-reason">Reason for change</Label>
                        <textarea
                            id="application-stage-reason"
                            className="min-h-20 w-full min-w-0 rounded-md border bg-background px-3 py-2 text-sm"
                            maxLength={2000}
                            value={form.reason}
                            onChange={(e) => change({ reason: e.target.value })}
                        />
                    </div>
                    {draft.dirty && (
                        <p className="text-xs text-muted-foreground">
                            This draft stays during navigation. Refresh or sign out clears it.
                        </p>
                    )}
                    {draft.error && (
                        <p role="alert" className="break-words text-sm text-destructive">
                            {draft.error}
                        </p>
                    )}
                    {draft.savedValues?.stageChanged && !draft.dirty && (
                        <p role="status" className="text-sm">
                            Stage change saved.
                        </p>
                    )}
                    <div className="flex min-w-0 flex-wrap gap-2">
                        <Button
                            className="h-auto min-h-8 max-md:min-h-10 max-w-full whitespace-normal"
                            disabled={draft.pending || !form.stageId || form.reason.trim().length < 3 || !!error || !data || outOfReach.length > 0}
                            onClick={save}
                        >
                            {draft.pending ? "Saving…" : "Save stage change"}
                        </Button>
                        <Button
                            className="h-auto min-h-8 max-md:min-h-10 max-w-full whitespace-normal"
                            variant="outline"
                            disabled={draft.pending}
                            onClick={restart}
                        >
                            Discard and refresh
                        </Button>
                    </div>
                </fieldset>
            )}
        </Card>
    );
}
