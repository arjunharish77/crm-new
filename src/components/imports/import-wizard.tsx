"use client";

import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/providers/auth-provider";
import { useConfirm } from "@/components/common/dialogs-provider";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import type { ImportJob, ImportPreview, ImportTemplate } from "@/app/dashboard/settings/integrations/integrations-shared";
import {
    applySavedMapping, buildSampleCsv, builtInImportFields, checkCsvFileMeta, checkCsvText, customImportFields, dateColumnPreviews, mappingsToPayload, MODULE_NOUN, setColumnMapping,
    type CustomFieldRow, type WizardModule,
} from "./import-mapping";
import {
    ACTIVE_JOB_STATUSES, canGoTo, importRequestBody, initialWizardState, stepBlocker, WIZARD_STEPS, wizardReducer, type WizardStep,
} from "./wizard-state";
import { canApproveImport } from "./can-import";
import { downloadImportReport, downloadTextFile } from "./download-report";
import { ImportStepper } from "./import-stepper";
import { UploadStep } from "./step-upload";
import { MapStep } from "./step-map";
import { DuplicatesStep, IMPORT_MATCH, type WorkspaceDuplicateRule } from "./step-duplicates";
import { PreviewStep } from "./step-preview";
import { ImportStep } from "./step-import";

const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

// Piece 4: the full-page CSV import wizard for leads and opportunities. It uses the same import API
// as Settings › Integrations › Imports (preview, job, templates, approve/reject/cancel, row report);
// the steps' rules live in wizard-state.ts and import-mapping.ts.
export function ImportWizard({ module }: { module: WizardModule }) {
    const { user } = useAuth();
    const confirm = useConfirm();
    const [state, dispatch] = useReducer(wizardReducer, module, (initialModule: WizardModule) => initialWizardState(initialModule));
    const noun = MODULE_NOUN[module];

    const [fileError, setFileError] = useState<string | null>(null);
    const [reading, setReading] = useState(false);
    const [fieldsNote, setFieldsNote] = useState<string | null>(null);
    const [templates, setTemplates] = useState<ImportTemplate[]>([]);
    const [selectedTemplateId, setSelectedTemplateId] = useState("");
    const [savingTemplate, setSavingTemplate] = useState(false);
    const [rules, setRules] = useState<WorkspaceDuplicateRule[] | null>(null);
    const [previewLoading, setPreviewLoading] = useState(false);
    const [previewError, setPreviewError] = useState<string | null>(null);
    const [creating, setCreating] = useState(false);
    const [job, setJob] = useState<ImportJob | null>(null);
    const [busy, setBusy] = useState(false);
    const [downloading, setDownloading] = useState(false);
    const panelRef = useRef<HTMLDivElement>(null);
    const shownStep = useRef(state.step);
    const previewToken = useRef(0);
    const stateRef = useRef(state);
    stateRef.current = state;

    // The fields: built-in ones plus the module's active custom fields.
    useEffect(() => {
        let active = true;
        apiFetch<CustomFieldRow[]>(`/custom-fields?objectType=${module}`)
            .then((rows) => { if (active) dispatch({ type: "FIELDS_LOADED", fields: [...builtInImportFields(module), ...customImportFields(rows)] }); })
            .catch(() => {
                if (!active) return;
                setFieldsNote("Custom fields couldn't be loaded, so only the standard fields are listed. Reload the page to try again.");
                dispatch({ type: "FIELDS_LOADED", fields: builtInImportFields(module) });
            });
        return () => { active = false; };
    }, [module]);

    const reloadTemplates = () => apiFetch<ImportTemplate[]>("/integrations/csv/templates")
        .then((rows) => setTemplates((Array.isArray(rows) ? rows : []).filter((template) => template.module === module)))
        .catch(() => undefined);
    useEffect(() => { reloadTemplates(); }, [module]);

    // The workspace's duplicate rules (admins only, like this page); shown on the Duplicates step.
    useEffect(() => {
        apiFetch<WorkspaceDuplicateRule[]>("/settings/duplicate-rules").then((rows) => setRules(Array.isArray(rows) ? rows : [])).catch(() => setRules(null));
    }, []);

    // Move focus to the new step for keyboard and screen reader users (not on first load).
    useEffect(() => {
        if (shownStep.current === state.step) return;
        shownStep.current = state.step;
        panelRef.current?.focus();
    }, [state.step]);

    const runPreview = async (token: number) => {
        setPreviewLoading(true);
        setPreviewError(null);
        try {
            const preview = await apiFetch<ImportPreview>("/integrations/csv/preview", { method: "POST", body: JSON.stringify(importRequestBody(stateRef.current)) });
            if (token === previewToken.current) dispatch({ type: "PREVIEW_LOADED", preview });
        } catch (error) {
            if (token === previewToken.current) setPreviewError(errorText(error, "The preview couldn't be loaded."));
        } finally {
            if (token === previewToken.current) setPreviewLoading(false);
        }
    };

    // Entering the Preview step (or changing the mapping and coming back) runs the server's dry run.
    useEffect(() => {
        if (state.step !== "preview" || state.preview) return;
        const token = ++previewToken.current;
        runPreview(token);
        return () => { previewToken.current += 1; setPreviewLoading(false); };
    }, [state.step, state.preview]);

    const refreshJob = async (id: string) => {
        const jobs = await apiFetch<ImportJob[]>("/integrations/csv/jobs").catch(() => null);
        const found = Array.isArray(jobs) ? jobs.find((item) => item.id === id) : undefined;
        if (found) {
            setJob(found);
            dispatch({ type: "JOB_UPDATED", status: found.status });
        }
    };
    const jobStatus = job?.status ?? "";
    useVisibleInterval(() => { if (job) refreshJob(job.id); }, jobStatus === "PENDING_APPROVAL" ? 10000 : 3000, !!job && ACTIVE_JOB_STATUSES.has(jobStatus));

    const handleFile = async (chosen: File) => {
        setFileError(null);
        const metaError = checkCsvFileMeta(chosen.name, chosen.size);
        if (metaError) { setFileError(metaError); return; }
        setReading(true);
        try {
            const result = checkCsvText(chosen.name, await chosen.text());
            if (!result.ok) { setFileError(result.error); return; }
            setSelectedTemplateId("");
            dispatch({ type: "FILE_LOADED", file: result.file });
        } catch {
            setFileError("The file couldn't be read. Check it is a CSV file and try again.");
        } finally {
            setReading(false);
        }
    };

    const handleLoadTemplate = (id: string) => {
        const template = templates.find((item) => item.id === id);
        if (!template || !state.file || !state.fields) return;
        const { mappings, applied, ignored } = applySavedMapping(template.mapping?.fields, state.file.headers, state.fields);
        setSelectedTemplateId(id);
        dispatch({ type: "SET_MAPPINGS", mappings });
        if (template.duplicateMode) dispatch({ type: "SET_DUPLICATE_MODE", mode: template.duplicateMode });
        toast.info(ignored ? `Loaded “${template.name}”: ${applied} columns mapped, ${ignored} not in this file or no longer available.` : `Loaded “${template.name}”: ${applied} columns mapped.`);
    };

    const handleSaveTemplate = async (name: string) => {
        if (!state.file) return;
        setSavingTemplate(true);
        try {
            const saved = await apiFetch<ImportTemplate>("/integrations/csv/templates", {
                method: "POST",
                body: JSON.stringify({ name, module, duplicateMode: state.duplicateMode, mappings: mappingsToPayload(state.file.headers, state.mappings) }),
            });
            toast.success(`Mapping “${name}” saved.`);
            await reloadTemplates();
            if (saved?.id) setSelectedTemplateId(saved.id);
        } catch (error) {
            toast.error(errorText(error, "The mapping couldn't be saved."));
        } finally {
            setSavingTemplate(false);
        }
    };

    const handleCreateJob = async () => {
        if (!state.preview || creating) return;
        setCreating(true);
        try {
            const created = await apiFetch<ImportJob>("/integrations/csv/jobs", { method: "POST", body: JSON.stringify(importRequestBody(state)) });
            setJob(created);
            dispatch({ type: "JOB_CREATED", job: { id: created.id, status: created.status } });
        } catch (error) {
            toast.error(errorText(error, "The import couldn't be started."));
        } finally {
            setCreating(false);
        }
    };

    const jobAction = async (action: "approve" | "reject" | "cancel") => {
        if (!job) return;
        if (action === "reject" && !(await confirm({ title: "Reject this import?", description: "It won't run.", confirmLabel: "Reject import", destructive: true }))) return;
        setBusy(true);
        try {
            await apiFetch(`/integrations/csv/jobs/${encodeURIComponent(job.id)}/${action}`, { method: "POST" });
            toast.success(action === "approve" ? "Import approved and queued." : action === "reject" ? "Import rejected." : "Cancel requested.");
            await refreshJob(job.id);
        } catch (error) {
            toast.error(errorText(error, "That didn't work. Try again."));
        } finally {
            setBusy(false);
        }
    };

    const handleDownloadReport = async () => {
        if (!job) return;
        setDownloading(true);
        try {
            await downloadImportReport(job.id);
        } catch (error) {
            toast.error(errorText(error, "The report couldn't be downloaded."));
        } finally {
            setDownloading(false);
        }
    };

    const startOver = () => {
        setJob(null);
        setFileError(null);
        setPreviewError(null);
        setSelectedTemplateId("");
        dispatch({ type: "RESET" });
    };

    const blocker = stepBlocker(state, state.step);
    const stepIndex = WIZARD_STEPS.indexOf(state.step);
    const matchFieldsMapped = useMemo(() => {
        const mapped = new Set(Object.values(state.mappings).filter(Boolean));
        return IMPORT_MATCH[module].fields.every((field) => mapped.has(field));
    }, [state.mappings, module]);
    // How each date column will be read, worked out only while the preview is on screen.
    const dates = useMemo(
        () => (state.step === "preview" && state.file ? dateColumnPreviews(state.file.rows, state.file.headers, state.mappings, state.fields) : []),
        [state.step, state.file, state.mappings, state.fields],
    );
    const isDone = (step: WizardStep) => !!state.job || (WIZARD_STEPS.indexOf(step) < stepIndex && stepBlocker(state, step) === null);
    const importRows = state.preview ? state.preview.wouldCreate + state.preview.wouldUpdate : 0;

    return (
        <div className="min-w-0 space-y-4">
            <ImportStepper current={state.step} isAvailable={(step) => canGoTo(state, step)} isDone={isDone} onGoTo={(step) => dispatch({ type: "GO_TO", step })} />

            <Card className="min-w-0 gap-0 p-4 sm:p-4">
                <div ref={panelRef} tabIndex={-1} className="min-w-0 focus-visible:outline-none" data-wizard-step={state.step}>
                    {state.step === "upload" ? (
                        <UploadStep module={module} file={state.file} error={fileError} reading={reading}
                            onFile={handleFile} onClear={() => { setFileError(null); dispatch({ type: "FILE_CLEARED" }); }}
                            onDownloadSample={() => downloadTextFile(`${module.toLowerCase()}_import_sample.csv`, buildSampleCsv(state.fields ?? builtInImportFields(module)))} />
                    ) : null}
                    {state.step === "map" && state.file && state.fields ? (
                        <>
                            {fieldsNote ? <p role="status" className="mb-3 text-sm text-muted-foreground">{fieldsNote}</p> : null}
                            <MapStep module={module} file={state.file} fields={state.fields} mappings={state.mappings}
                                onChange={(header, target) => dispatch({ type: "SET_MAPPINGS", mappings: setColumnMapping(state.mappings, header, target) })}
                                savedMappings={templates} selectedSavedId={selectedTemplateId} onLoadSaved={handleLoadTemplate}
                                onSave={handleSaveTemplate} saving={savingTemplate} />
                        </>
                    ) : null}
                    {state.step === "duplicates" ? (
                        <DuplicatesStep module={module} mode={state.duplicateMode} onChange={(mode) => dispatch({ type: "SET_DUPLICATE_MODE", mode })} matchFieldsMapped={matchFieldsMapped} rules={rules} />
                    ) : null}
                    {state.step === "preview" ? (
                        <PreviewStep module={module} preview={state.preview} dates={dates} loading={previewLoading} error={previewError}
                            onRetry={() => runPreview(++previewToken.current)} onEditMapping={() => dispatch({ type: "GO_TO", step: "map" })} />
                    ) : null}
                    {state.step === "import" && job ? (
                        <ImportStep module={module} job={job} canApprove={canApproveImport(user)} busy={busy} downloading={downloading}
                            onApprove={() => jobAction("approve")} onReject={() => jobAction("reject")} onCancel={() => jobAction("cancel")}
                            onDownloadReport={handleDownloadReport} onStartOver={startOver} onUndone={() => refreshJob(job.id)} />
                    ) : null}
                </div>

                {state.step !== "import" ? (
                    <div className="mt-4 flex min-w-0 flex-wrap items-center justify-between gap-3 border-t pt-4">
                        <div>
                            {stepIndex > 0 ? (
                                <Button type="button" variant="outline" onClick={() => dispatch({ type: "BACK" })}>
                                    <ArrowLeft className="size-4" />
                                    Back
                                </Button>
                            ) : null}
                        </div>
                        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-3">
                            {blocker && !(state.step === "preview" && (previewLoading || previewError)) ? (
                                <p id="import-wizard-blocker" className="min-w-0 basis-full text-right text-sm text-muted-foreground sm:basis-auto">{blocker}</p>
                            ) : null}
                            {state.step === "preview" ? (
                                <Button type="button" disabled={!!blocker || creating} aria-describedby={blocker ? "import-wizard-blocker" : undefined} onClick={handleCreateJob}>
                                    <Upload className="size-4" />
                                    {creating ? "Starting…" : `Import ${noun.many}${state.preview ? ` (${importRows} ${importRows === 1 ? "row" : "rows"})` : ""}`}
                                </Button>
                            ) : (
                                <Button type="button" disabled={!!blocker} aria-describedby={blocker ? "import-wizard-blocker" : undefined} onClick={() => dispatch({ type: "NEXT" })}>
                                    Continue
                                    <ArrowRight className="size-4" />
                                </Button>
                            )}
                        </div>
                    </div>
                ) : null}
            </Card>
        </div>
    );
}
