"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/providers/auth-provider";
import { canUseApplications } from "@/lib/application-access";
import { applicationPrefill, impliedForForm, type ApplicationForm } from "@/lib/application-defaults";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ErrorState } from "@/components/common/error-state";
import { RecordPicker } from "@/components/common/record-picker";
import { ApplicationSelect, applicationErrorMessage } from "@/components/applications/fields";
import { ApplicationFieldInputs, filledValues, useApplicationFieldCheck, type ApplicationFormField } from "@/components/applications/application-field-inputs";
import { useRetainedEditorDraft } from "@/providers/editor-draft-provider";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";

const EMPTY: ApplicationForm = { leadId: "", programId: "", stageId: "", courseId: "", intakeId: "", opportunityId: "", requestKey: "" };
// Fields that belong to the chosen program: choosing another program starts them afresh.
const DEPENDENTS = ["stageId", "courseId", "intakeId", "opportunityId"] as const;

export function CreateApplicationDialog({ open, onClose, defaults }: { open: boolean; onClose: () => void; defaults?: { leadId?: string | null; opportunityId?: string | null } }) {
    const { user } = useAuth();
    const enabled = useModuleEnabled("PRODUCT_CATALOG");
    const allowed = canUseApplications(user, "create") && enabled;
    const router = useRouter();
    const defaultLead = defaults?.leadId ?? "";
    const defaultOpportunity = defaults?.opportunityId ?? "";
    const contextual = !!(defaultLead || defaultOpportunity);
    // One draft per starting record; the Applications page keeps its own.
    const { draft, update, current } = useRetainedEditorDraft(contextual ? `application:create:${defaultLead}:${defaultOpportunity}` : "application:create");
    const initial = useMemo<ApplicationForm>(() => ({ ...EMPTY, leadId: defaultLead, opportunityId: defaultOpportunity }), [defaultLead, defaultOpportunity]);
    // `touched` lists the fields the user set (even to empty); automatic filling never reuses them.
    const ready = !!draft.values;
    const form: ApplicationForm = draft.values?.form ?? initial;

    useEffect(() => {
        if (!open) return;
        const now = current();
        // The page's draft is kept as before. A draft opened from a record that holds no edits
        // is rebuilt, so it picks up that record's current values.
        if (now.values && (!contextual || now.dirty || now.pending)) return;
        update({ values: { form: { ...initial, requestKey: crypto.randomUUID() }, touched: [] }, dirty: false, error: "" });
    }, [open, contextual, initial, current, update]);

    const setField = (key: keyof ApplicationForm, value: string) => {
        const latest = current().values;
        const touched = new Set<string>(latest?.touched ?? []);
        const next: ApplicationForm = { ...(latest?.form ?? initial), [key]: value };
        touched.add(key);
        if (key === "programId") DEPENDENTS.forEach((field) => { next[field] = ""; touched.delete(field); });
        else if (key === "leadId") { next.opportunityId = ""; touched.delete("opportunityId"); }
        update({ values: { ...latest, form: next, touched: [...touched] }, dirty: true });
    };
    const canDismiss = useEditorDismissGuard(open && draft.dirty, open && draft.pending, () => update({ values: null, dirty: false, error: "" }));
    const close = () => {
        if (canDismiss(close)) onClose();
    };

    const [options, setOptions] = useState<any>({ programs: [], stages: [], courses: [], intakes: [], opportunities: [] }),
        [optionError, setOptionError] = useState(""),
        [optionsLoading, setOptionsLoading] = useState(false),
        [optionAttempt, setOptionAttempt] = useState(0);
    // The workspace's own fields. What was typed stays when another program without that field is chosen, and isn't sent.
    const ownFields: ApplicationFormField[] = useMemo(() => (form.programId ? options.fields ?? [] : []), [options.fields, form.programId]);
    const own: Record<string, unknown> = draft.values?.own ?? {};
    const must = useMemo(() => {
        const asked = new Set<string>(options.stages.find((stage: any) => stage.id === form.stageId)?.requiredFieldIds ?? []);
        return new Set(ownFields.filter((field) => field.isRequired || asked.has(field.id)).map((field) => field.key));
    }, [ownFields, options.stages, form.stageId]);
    const { check } = useApplicationFieldCheck(ownFields, must, form.programId || null);
    const [ownErrors, setOwnErrors] = useState<Record<string, string>>({});
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);
    useEffect(() => {
        if (!open || !allowed || !ready) return;
        const controller = new AbortController();
        const asked = { programId: form.programId, leadId: form.leadId };
        setOptionsLoading(true);
        setOptionError("");
        const timer = setTimeout(
            () =>
                apiFetch<any>(
                    `/applications/options?programId=${encodeURIComponent(form.programId)}&leadId=${encodeURIComponent(form.leadId)}&opportunityId=${encodeURIComponent(form.opportunityId)}`,
                    { signal: controller.signal },
                )
                    .then((value) => {
                        if (controller.signal.aborted) return;
                        setOptions(value);
                        // Fill from the newest form, never the one this request started with.
                        const latest = current().values;
                        if (!latest) return;
                        const now: ApplicationForm = latest.form;
                        if (now.programId !== asked.programId || now.leadId !== asked.leadId) return; // a newer load follows
                        const touched = new Set<string>(latest.touched ?? []);
                        const patch = applicationPrefill(now, { ...value, implied: impliedForForm(now, value.implied) });
                        for (const key of Object.keys(patch)) if (touched.has(key)) delete (patch as any)[key];
                        // Every patch fills a field that was empty, so the reloads it causes end.
                        if (Object.keys(patch).length) update({ values: { ...latest, form: { ...now, ...patch } }, dirty: current().dirty });
                    })
                    .catch((error) => {
                        if (!controller.signal.aborted) setOptionError(applicationErrorMessage(error));
                    })
                    .finally(() => {
                        if (!controller.signal.aborted) setOptionsLoading(false);
                    }),
            200,
        );
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, allowed, ready, form.programId, form.leadId, form.opportunityId, optionAttempt]);

    const create = async () => {
        if (current().pending || !ready) return;
        const values = filledValues(ownFields, own), wrong = check(values);
        setOwnErrors(wrong);
        if (Object.keys(wrong).length) { update({ error: "Some fields still need you. They are marked above." }); return; }
        update({ pending: true, error: "" });
        try {
            const result = await apiFetch<any>("/applications", {
                method: "POST",
                body: JSON.stringify({
                    ...form,
                    courseId: form.courseId || null,
                    intakeId: form.intakeId || null,
                    opportunityId: form.opportunityId || null,
                    ...(Object.keys(values).length ? { customFields: values } : {}),
                }),
            });
            update({ values: null, dirty: false, error: "" });
            if (alive.current) {
                onClose();
                router.push("/dashboard/applications/" + result.id);
            }
        } catch (error) {
            update({ error: applicationErrorMessage(error) });
        } finally {
            update({ pending: false });
        }
    };

    return (
        <StandardDialog
            open={open}
            onClose={close}
            title="Create application"
            subtitle="The application number is assigned when you save."
            actions={
                <>
                    <Button className="h-auto min-h-8 max-md:min-h-10 max-w-full whitespace-normal break-words" variant="outline" disabled={draft.pending} onClick={close}>
                        Cancel
                    </Button>
                    <Button
                        className="h-auto min-h-8 max-md:min-h-10 max-w-full whitespace-normal break-words"
                        disabled={draft.pending || !ready || optionsLoading || !!optionError || !form.leadId || !form.programId || !form.stageId}
                        onClick={create}
                    >
                        {draft.pending ? "Creating…" : "Create application"}
                    </Button>
                </>
            }
        >
            <fieldset disabled={draft.pending} className="min-w-0 space-y-3">
                {draft.dirty && <p className="text-xs text-muted-foreground">This draft is kept during navigation. Refreshing or signing out clears it.</p>}
                <div className="min-w-0 space-y-2">
                    <Label htmlFor="application-lead">Applicant</Label>
                    <RecordPicker id="application-lead" entity="lead" value={form.leadId || null} allowClear={false} onChange={(id) => setField("leadId", id ?? "")} placeholder="Search for a lead" />
                </div>
                {optionError ? <ErrorState description={optionError} onRetry={() => setOptionAttempt((n) => n + 1)} /> : null}
                {optionsLoading && (
                    <p role="status" className="text-sm">
                        Loading available choices…
                    </p>
                )}
                <ApplicationSelect
                    id="application-program"
                    label="Program"
                    value={form.programId}
                    onChange={(v) => setField("programId", v)}
                    items={options.programs.map((p: any) => ({ id: p.id, name: p.universityName + " — " + p.name }))}
                />
                <div className="grid min-w-0 items-start gap-3 sm:grid-cols-2">
                <ApplicationSelect id="application-stage" label="Initial stage" value={form.stageId} onChange={(v) => setField("stageId", v)} items={options.stages} disabled={!form.programId || optionsLoading} />
                <ApplicationSelect id="application-course" label="Course (optional)" value={form.courseId} onChange={(v) => setField("courseId", v)} items={options.courses} optional disabled={!form.programId || optionsLoading} />
                <ApplicationSelect id="application-intake" label="Intake (optional)" value={form.intakeId} onChange={(v) => setField("intakeId", v)} items={options.intakes} optional disabled={!form.programId || optionsLoading} />
                <ApplicationSelect
                    id="application-opportunity"
                    label="Linked opportunity (optional)"
                    value={form.opportunityId}
                    onChange={(v) => setField("opportunityId", v)}
                    items={options.opportunities}
                    optional
                    disabled={!form.programId || !form.leadId || optionsLoading}
                />
                </div>
                {ownFields.some((field) => !field.readOnly) ? (
                    <ApplicationFieldInputs fields={ownFields} must={must} values={own} programId={form.programId || null} errors={ownErrors} onChange={(next) => update({ values: { ...current().values, own: next }, dirty: true })} />
                ) : null}
                {form.programId && !optionsLoading && !options.stages.length && (
                    <p role="alert" className="text-sm">
                        No open application stages are configured for this program. Ask a catalog administrator to add one.
                    </p>
                )}
                <p className="text-xs text-muted-foreground">Owner: the lead&apos;s owner (or the opportunity&apos;s), when you can see their applications; otherwise you.</p>
                {draft.error && (
                    <p role="alert" className="break-words text-sm text-destructive">
                        {draft.error}
                    </p>
                )}
            </fieldset>
        </StandardDialog>
    );
}
