"use client";

import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";

/**
 * Put inside a `StandardDialog` whose form used to sit in the page (settings standard, 24 Dec 2026):
 * with typed text that isn't saved, Escape, a click outside and the close button ask "Discard your
 * unsaved changes?" first, and nothing closes the window while its save is running. Cancel stays a
 * plain close: it is a choice, not an accident.
 */
export function UnsavedGuard({ dirty, pending = false }: { dirty: boolean; pending?: boolean }) {
    useEditorDismissGuard(dirty, pending);
    return null;
}

/** True when what is in the form differs from what it opened with (both as plain data). */
export function differs(current: unknown, opened: unknown): boolean {
    return JSON.stringify(current ?? null) !== JSON.stringify(opened ?? null);
}
