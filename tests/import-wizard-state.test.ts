import { describe, expect, it } from "vitest";
import { builtInImportFields, customImportFields, MAX_REQUEST_BYTES, type ParsedCsvFile } from "@/components/imports/import-mapping";
import { canGoTo, importRequestBody, initialWizardState, jobStatusText, stepBlocker, wizardReducer, type WizardAction, type WizardState } from "@/components/imports/wizard-state";

// Piece 4 (import wizard): the step state machine.
const fields = [...builtInImportFields("LEAD"), ...customImportFields([{ key: "city", label: "City" }])];
const file: ParsedCsvFile = {
    fileName: "leads.csv",
    headers: ["Name", "Email", "City", "Notes"],
    rows: [{ Name: "Asha", Email: "a@x.io", City: "Pune", Notes: "n" }, { Name: "Ravi", Email: "", City: "", Notes: "" }],
    lines: [2, 3],
};
const preview = { total: 2, wouldCreate: 2, wouldUpdate: 0, wouldSkip: 0, wouldFail: 0, isDestructive: false, sampleErrors: [] };
const run = (state: WizardState, ...actions: WizardAction[]) => actions.reduce(wizardReducer, state);
const loaded = () => run(initialWizardState("LEAD"), { type: "FIELDS_LOADED", fields }, { type: "FILE_LOADED", file });

describe("upload", () => {
    it("blocks until the fields and a file are there; a file is auto-mapped", () => {
        const start = initialWizardState("LEAD");
        expect(stepBlocker(start, "upload")).toMatch(/Loading/);
        const withFields = wizardReducer(start, { type: "FIELDS_LOADED", fields });
        expect(stepBlocker(withFields, "upload")).toMatch(/Upload a CSV/);
        expect(wizardReducer(withFields, { type: "NEXT" }).step).toBe("upload");
        const state = wizardReducer(withFields, { type: "FILE_LOADED", file });
        expect(state.mappings).toEqual({ Name: "name", Email: "email", City: "customFields.city", Notes: "" });
        expect(stepBlocker(state, "upload")).toBeNull();
        expect(wizardReducer(state, { type: "NEXT" }).step).toBe("map");
    });
    it("a field list that arrives after the file re-runs the match until the person edits it", () => {
        const early = run(initialWizardState("LEAD"), { type: "FILE_LOADED", file });
        expect(early.mappings.City).toBe("");
        expect(wizardReducer(early, { type: "FIELDS_LOADED", fields }).mappings.City).toBe("customFields.city");
        const touched = run(early, { type: "SET_MAPPINGS", mappings: { Name: "name", Email: "", City: "", Notes: "" } }, { type: "FIELDS_LOADED", fields });
        expect(touched.mappings.Email).toBe("");
    });
    it("removing the file goes back to an empty upload step", () => {
        const state = run(loaded(), { type: "NEXT" }, { type: "FILE_CLEARED" });
        expect(state).toMatchObject({ step: "upload", file: null, mappings: {} });
    });
});

describe("map", () => {
    it("blocks on a missing required field and on a field mapped twice", () => {
        const noName = run(loaded(), { type: "NEXT" }, { type: "SET_MAPPINGS", mappings: { Name: "", Email: "email", City: "", Notes: "" } });
        expect(stepBlocker(noName, "map")).toBe("Map the required field: Lead name.");
        expect(wizardReducer(noName, { type: "NEXT" }).step).toBe("map");
        const twice = wizardReducer(noName, { type: "SET_MAPPINGS", mappings: { Name: "name", Email: "email", City: "email", Notes: "" } });
        expect(stepBlocker(twice, "map")).toMatch(/one column only/);
        const none = wizardReducer(noName, { type: "SET_MAPPINGS", mappings: { Name: "", Email: "", City: "", Notes: "" } });
        expect(stepBlocker(none, "map")).toMatch(/at least one column/);
    });
    it("blocks when the data to send is over the request limit", () => {
        const big = "x".repeat(1024);
        const rows = Array.from({ length: Math.ceil(MAX_REQUEST_BYTES / 1024) + 10 }, () => ({ Name: big }));
        const state = run(initialWizardState("LEAD"), { type: "FIELDS_LOADED", fields }, { type: "FILE_LOADED", file: { fileName: "big.csv", headers: ["Name"], rows, lines: rows.map((_, index) => index + 2) } });
        expect(stepBlocker(state, "map")).toMatch(/split the file/);
    });
    it("builds the request body from the mapped columns only", () => {
        const body = importRequestBody(loaded());
        expect(body).toEqual({
            module: "LEAD", duplicateMode: "SKIP", fileName: "leads.csv",
            mappings: [{ source: "Name", target: "name" }, { source: "Email", target: "email" }, { source: "City", target: "customFields.city" }],
            rows: [{ Name: "Asha", Email: "a@x.io", City: "Pune" }, { Name: "Ravi", Email: "", City: "" }],
        });
    });
});

describe("preview and navigation", () => {
    const atPreview = () => run(loaded(), { type: "NEXT" }, { type: "NEXT" }, { type: "NEXT" });
    it("walks upload → map → duplicates → preview, and preview needs the dry run before importing", () => {
        const state = atPreview();
        expect(state.step).toBe("preview");
        expect(stepBlocker(state, "preview")).toMatch(/preview/);
        expect(wizardReducer(state, { type: "JOB_CREATED", job: { id: "j", status: "QUEUED" } }).job).toBeNull();
        const ready = wizardReducer(state, { type: "PREVIEW_LOADED", preview });
        expect(stepBlocker(ready, "preview")).toBeNull();
        // NEXT never reaches the import step: only creating the job does.
        expect(wizardReducer(ready, { type: "NEXT" }).step).toBe("preview");
    });
    it("a preview that arrives after leaving the step is ignored", () => {
        const left = wizardReducer(atPreview(), { type: "BACK" });
        expect(wizardReducer(left, { type: "PREVIEW_LOADED", preview }).preview).toBeNull();
    });
    it("changing the mapping or the duplicate mode drops the preview", () => {
        const ready = wizardReducer(atPreview(), { type: "PREVIEW_LOADED", preview });
        const back = run(ready, { type: "GO_TO", step: "map" });
        expect(back.step).toBe("map");
        expect(back.preview).not.toBeNull(); // just looking doesn't drop it
        expect(wizardReducer(back, { type: "SET_MAPPINGS", mappings: { ...back.mappings, Notes: "" } }).preview).toBeNull();
        expect(wizardReducer(back, { type: "SET_DUPLICATE_MODE", mode: "UPDATE" }).preview).toBeNull();
        expect(wizardReducer(back, { type: "SET_DUPLICATE_MODE", mode: "SKIP" })).toBe(back);
    });
    it("the stepper jumps back freely and forward only past complete steps", () => {
        const start = run(initialWizardState("LEAD"), { type: "FIELDS_LOADED", fields });
        expect(canGoTo(start, "map")).toBe(false);
        const state = loaded();
        expect(canGoTo(state, "duplicates")).toBe(true);
        expect(canGoTo(state, "preview")).toBe(true);
        expect(canGoTo(state, "import")).toBe(false);
        const blocked = wizardReducer(state, { type: "SET_MAPPINGS", mappings: { Name: "", Email: "email", City: "", Notes: "" } });
        expect(canGoTo(blocked, "duplicates")).toBe(false);
        expect(wizardReducer(blocked, { type: "GO_TO", step: "preview" }).step).toBe("upload");
    });
});

describe("import", () => {
    const created = () => run(loaded(), { type: "NEXT" }, { type: "NEXT" }, { type: "NEXT" }, { type: "PREVIEW_LOADED", preview }, { type: "JOB_CREATED", job: { id: "job-1", status: "QUEUED" } });
    it("creating the job moves to the import step and closes the earlier steps", () => {
        const state = created();
        expect(state).toMatchObject({ step: "import", job: { id: "job-1", status: "QUEUED" } });
        for (const action of [{ type: "BACK" }, { type: "GO_TO", step: "map" }, { type: "FILE_CLEARED" }, { type: "SET_DUPLICATE_MODE", mode: "CREATE" }] as WizardAction[]) {
            expect(wizardReducer(state, action)).toBe(state);
        }
        expect(canGoTo(state, "upload")).toBe(false);
    });
    it("status updates are kept, and RESET starts again with the same fields", () => {
        const updated = wizardReducer(created(), { type: "JOB_UPDATED", status: "COMPLETED" });
        expect(updated.job?.status).toBe("COMPLETED");
        const reset = wizardReducer(updated, { type: "RESET" });
        expect(reset).toEqual({ ...initialWizardState("LEAD"), fields });
    });
    it("explains job statuses in plain words", () => {
        expect(jobStatusText("PENDING_APPROVAL")).toBe("Waiting for approval");
        expect(jobStatusText("COMPLETED_WITH_ERRORS")).toMatch(/some rows/);
        expect(jobStatusText("SOMETHING_NEW")).toBe("something new");
    });
});
