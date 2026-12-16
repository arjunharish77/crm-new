// Piece 4 (import wizard): the step state machine. Pure (no React), so the navigation rules are
// unit-tested on their own (tests/import-wizard-state.test.ts). The wizard component keeps this state
// with useReducer and does the fetching; the reducer only decides what may happen next.
import type { ImportPreview } from "@/app/dashboard/settings/integrations/integrations-shared";
import {
    autoMatchColumns, duplicateTargets, formatBytes, mappedCount, MAX_REQUEST_BYTES, missingRequiredFields, projectRows, requestBytes,
    mappingsToPayload,
    type ColumnMappings, type DuplicateMode, type ImportFieldOption, type ParsedCsvFile, type WizardModule,
} from "./import-mapping";

export const WIZARD_STEPS = ["upload", "map", "duplicates", "preview", "import"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

export const STEP_LABELS: Record<WizardStep, string> = {
    upload: "Upload CSV",
    map: "Map columns",
    duplicates: "Duplicates",
    preview: "Preview",
    import: "Import",
};

export interface WizardJob {
    id: string;
    status: string;
}

export interface WizardState {
    module: WizardModule;
    step: WizardStep;
    /** The fields columns can be mapped to (built-in + custom); null until the custom fields load. */
    fields: ImportFieldOption[] | null;
    file: ParsedCsvFile | null;
    mappings: ColumnMappings;
    /** False until the person changes a mapping: until then a late field list re-runs the auto-match. */
    mappingTouched: boolean;
    duplicateMode: DuplicateMode;
    preview: ImportPreview | null;
    /** Set once the import job is created: from then on the earlier steps are closed. */
    job: WizardJob | null;
}

export type WizardAction =
    | { type: "FIELDS_LOADED"; fields: ImportFieldOption[] }
    | { type: "FILE_LOADED"; file: ParsedCsvFile }
    | { type: "FILE_CLEARED" }
    | { type: "SET_MAPPINGS"; mappings: ColumnMappings }
    | { type: "SET_DUPLICATE_MODE"; mode: DuplicateMode }
    | { type: "PREVIEW_LOADED"; preview: ImportPreview }
    | { type: "JOB_CREATED"; job: WizardJob }
    | { type: "JOB_UPDATED"; status: string }
    | { type: "GO_TO"; step: WizardStep }
    | { type: "NEXT" }
    | { type: "BACK" }
    | { type: "RESET" };

export function initialWizardState(module: WizardModule, fields: ImportFieldOption[] | null = null): WizardState {
    return { module, step: "upload", fields, file: null, mappings: {}, mappingTouched: false, duplicateMode: "SKIP", preview: null, job: null };
}

/** The request body sent to the preview and job endpoints. */
export function importRequestBody(state: WizardState) {
    const headers = state.file?.headers ?? [];
    return {
        module: state.module,
        duplicateMode: state.duplicateMode,
        rows: state.file ? projectRows(state.file.rows, headers, state.mappings) : [],
        mappings: mappingsToPayload(headers, state.mappings),
        fileName: state.file?.fileName ?? "",
    };
}

// The size check runs on every render of the stepper and footer; the body is only rebuilt when the
// file or the mapping changes (both are replaced, never mutated).
let sizeCache: { file: ParsedCsvFile; mappings: ColumnMappings; bytes: number } | null = null;
export function mappedRequestBytes(state: WizardState): number {
    if (!state.file) return 0;
    if (sizeCache && sizeCache.file === state.file && sizeCache.mappings === state.mappings) return sizeCache.bytes;
    const bytes = requestBytes(importRequestBody(state));
    sizeCache = { file: state.file, mappings: state.mappings, bytes };
    return bytes;
}

/** Why the person can't leave `step` going forward, or null when they can. */
export function stepBlocker(state: WizardState, step: WizardStep): string | null {
    switch (step) {
        case "upload":
            if (!state.fields) return "Loading the fields you can import into…";
            return state.file ? null : "Upload a CSV file to continue.";
        case "map": {
            if (!state.file || !state.fields) return "Upload a CSV file first.";
            if (mappedCount(state.mappings) === 0) return "Map at least one column.";
            const missing = missingRequiredFields(state.mappings, state.fields);
            if (missing.length) return `Map the required ${missing.length === 1 ? "field" : "fields"}: ${missing.map((field) => field.label).join(", ")}.`;
            const twice = duplicateTargets(state.mappings);
            if (twice.length) return "Each field can be mapped from one column only.";
            const bytes = mappedRequestBytes(state);
            if (bytes > MAX_REQUEST_BYTES) return `The mapped data is ${formatBytes(bytes)}; up to ${formatBytes(MAX_REQUEST_BYTES)} can be sent in one import. Skip columns you don't need or split the file.`;
            return null;
        }
        case "duplicates":
            return null;
        case "preview":
            return state.preview ? null : "Wait for the preview to finish.";
        case "import":
            return "This is the last step.";
    }
}

/** Whether the stepper may jump straight to `target` (earlier steps always; later ones when every step before is complete). */
export function canGoTo(state: WizardState, target: WizardStep): boolean {
    const targetIndex = WIZARD_STEPS.indexOf(target);
    const currentIndex = WIZARD_STEPS.indexOf(state.step);
    if (state.job) return target === "import";
    if (target === "import") return false; // only by creating the job
    if (targetIndex <= currentIndex) return true;
    return WIZARD_STEPS.slice(0, targetIndex).every((step) => stepBlocker(state, step) === null);
}

const withoutPreview = (state: WizardState): WizardState => ({ ...state, preview: null });

export function wizardReducer(state: WizardState, action: WizardAction): WizardState {
    // After the job is created only its status changes, or a fresh start.
    if (state.job && action.type !== "JOB_UPDATED" && action.type !== "RESET") return state;
    switch (action.type) {
        case "FIELDS_LOADED": {
            const next = { ...state, fields: action.fields };
            if (state.file && !state.mappingTouched) return withoutPreview({ ...next, mappings: autoMatchColumns(state.file.headers, action.fields) });
            return next;
        }
        case "FILE_LOADED":
            return {
                ...state,
                file: action.file,
                mappings: state.fields ? autoMatchColumns(action.file.headers, state.fields) : Object.fromEntries(action.file.headers.map((header) => [header, ""])),
                mappingTouched: false,
                preview: null,
                step: "upload",
            };
        case "FILE_CLEARED":
            return { ...state, file: null, mappings: {}, mappingTouched: false, preview: null, step: "upload" };
        case "SET_MAPPINGS":
            return withoutPreview({ ...state, mappings: action.mappings, mappingTouched: true });
        case "SET_DUPLICATE_MODE":
            return action.mode === state.duplicateMode ? state : withoutPreview({ ...state, duplicateMode: action.mode });
        case "PREVIEW_LOADED":
            return state.step === "preview" ? { ...state, preview: action.preview } : state;
        case "JOB_CREATED":
            if (state.step !== "preview" || !state.preview) return state;
            return { ...state, job: action.job, step: "import" };
        case "JOB_UPDATED":
            return state.job ? { ...state, job: { ...state.job, status: action.status } } : state;
        case "GO_TO":
            return canGoTo(state, action.step) ? { ...state, step: action.step } : state;
        case "NEXT": {
            const index = WIZARD_STEPS.indexOf(state.step);
            const next = WIZARD_STEPS[index + 1];
            if (!next || next === "import" || stepBlocker(state, state.step)) return state;
            return { ...state, step: next };
        }
        case "BACK": {
            const index = WIZARD_STEPS.indexOf(state.step);
            return index > 0 ? { ...state, step: WIZARD_STEPS[index - 1] } : state;
        }
        case "RESET":
            return initialWizardState(state.module, state.fields);
    }
}

export const ACTIVE_JOB_STATUSES = new Set(["QUEUED", "PROCESSING", "PENDING_APPROVAL"]);
export const FINISHED_JOB_STATUSES = new Set(["COMPLETED", "COMPLETED_WITH_ERRORS", "CANCELLED", "FAILED", "REJECTED"]);

/** Plain words for an import job's status. */
export function jobStatusText(status: string): string {
    switch (status) {
        case "QUEUED": return "Waiting to start";
        case "PROCESSING": return "Importing";
        case "PENDING_APPROVAL": return "Waiting for approval";
        case "COMPLETED": return "Finished";
        case "COMPLETED_WITH_ERRORS": return "Finished with some rows not imported";
        case "CANCELLED": return "Cancelled";
        case "FAILED": return "Failed";
        case "REJECTED": return "Rejected";
        default: return status.replace(/_/g, " ").toLowerCase();
    }
}
