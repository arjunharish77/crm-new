import { parseDocument, type DocumentIssue, type PortalDocument } from "@/lib/portals/document";
import { saidBy, type DraftConflict, type PortalApiError, type SavedDraft } from "../portal-api";
import { isDirty, type BuilderStore } from "./store";

// Saves the draft a moment after the last change. One save at a time; what was typed meanwhile goes with the next.
// Apart from React, so its rules can be tested.

export const PAUSE_MS = 1500, RETRY_MS = [5_000, 15_000, 30_000];
export type SaveState = { kind: "saved" | "waiting" | "saving" | "failed" | "invalid" | "conflict"; at: string | null; message?: string };
export type SaveInfo = { state: SaveState; issues: DocumentIssue[]; conflict: DraftConflict | null };
export type Autosave = {
    get: () => SaveInfo; subscribe: (listener: () => void) => () => void;
    /** Everything up to now is on the server when this answers true. */
    saveNow: () => Promise<boolean>;
    /** After somebody else changed the draft: theirs instead of ours, or ours over theirs. Throws when theirs can't be loaded. */
    settle: (keep: "mine" | "theirs") => Promise<void>;
    start: () => () => void;
};
type Calls = {
    save: (input: { document: PortalDocument; baseRevision: number; force?: boolean }) => Promise<SavedDraft>;
    load: () => Promise<{ draft: PortalDocument; draftRevision: number; draftUpdatedAt: string }>;
};

export function createAutosave(store: BuilderStore, calls: Calls, savedAt: string, readOnly = false): Autosave {
    let info: SaveInfo = { state: { kind: "saved", at: savedAt }, issues: [], conflict: null };
    let timer: ReturnType<typeof setTimeout> | null = null, busy: Promise<boolean> | null = null, tries = 0, running = false;
    const listeners = new Set<() => void>();
    const tell = (kind: SaveState["kind"], more: { at?: string; message?: string; issues?: DocumentIssue[]; conflict?: DraftConflict | null } = {}) => {
        info = { state: { kind, at: more.at ?? info.state.at, ...(more.message ? { message: more.message } : {}) }, issues: more.issues ?? info.issues, conflict: more.conflict === undefined ? info.conflict : more.conflict };
        for (const listener of listeners) listener();
    };
    const plan = (wait: number) => { if (!running) return; if (timer) clearTimeout(timer); timer = setTimeout(() => void save(false), wait); };

    const send = async (force: boolean): Promise<boolean> => {
        const { document, revision } = store.get(), checked = parseDocument(document);
        if (!checked.ok) { tell("invalid", { issues: checked.issues }); return false; }
        tell("saving", { issues: [] });
        try {
            const kept = await calls.save({ document, baseRevision: revision, ...(force ? { force } : {}) });
            tries = 0;
            store.dispatch({ type: "saved", sent: document, document: kept.document, revision: kept.revision });
            tell(isDirty(store.get()) ? "waiting" : "saved", { at: kept.updatedAt, conflict: null });
            return true;
        } catch (error) {
            const { status, body } = error as PortalApiError, message = saidBy(error);
            if (status === 409 && body?.code === "DRAFT_CHANGED") tell("conflict", { conflict: { by: body.by ?? null, at: body.at ?? null, revision: body.revision ?? revision } });
            else if (status === 422) tell("invalid", { issues: body?.issues ?? [], message });
            else {
                tell("failed", { message });
                // A dropped connection or a busy server passes; a refusal stays one until something changes.
                if (!info.conflict && (!status || status === 408 || status === 429 || status >= 500)) plan(RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)]);
            }
            return false;
        }
    };
    const save = async (force: boolean): Promise<boolean> => {
        if (timer) { clearTimeout(timer); timer = null; }
        while (busy) await busy;
        if (readOnly || (!force && !isDirty(store.get()))) return !isDirty(store.get());
        if (info.conflict && !force) return false;
        busy = send(force);
        const done = await busy;
        busy = null;
        if (done && isDirty(store.get())) plan(PAUSE_MS);
        return done && !isDirty(store.get());
    };
    return {
        get: () => info,
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        saveNow: () => save(false),
        settle: async (keep) => {
            if (keep === "mine") { await save(true); return; }
            const { draft, draftRevision, draftUpdatedAt } = await calls.load();
            store.dispatch({ type: "load", document: draft, revision: draftRevision });
            tell("saved", { at: draftUpdatedAt, issues: [], conflict: null });
        },
        start: () => {
            if (readOnly) return () => undefined;
            running = true;
            let before = store.get().document;
            const stop = store.subscribe(() => {
                const now = store.get();
                if (now.document === before) return;
                before = now.document;
                if (info.conflict) return;
                tries = 0;
                if (!isDirty(now)) { if (!busy) { if (timer) { clearTimeout(timer); timer = null; } if (info.state.kind !== "saved") tell("saved", { issues: [] }); } return; }
                if (!busy) tell("waiting");
                plan(PAUSE_MS);
            });
            return () => { running = false; stop(); if (timer) { clearTimeout(timer); timer = null; } };
        },
    };
}
