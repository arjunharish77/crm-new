"use client";

import type { ReactNode } from "react";
import { lazyWindow } from "@/components/common/lazy-window";
import type { MessageDoc } from "@/lib/internal-tickets/message-doc";
import type { TicketPerson } from "@/lib/internal-tickets/types";

export type TicketEditorProps = {
    /** `json` is the editor's own document: send it as `body`, the server keeps only what is allowed. */
    onChange: (json: unknown, isEmpty: boolean) => void;
    ariaLabel: string;
    placeholder?: string;
    autoFocus?: boolean;
    /** For the chat: low, and Enter sends on a computer. */
    compact?: boolean;
    /** Offered first after "@"; everyone else is found by typing. */
    people?: TicketPerson[];
    initial?: MessageDoc | null;
    /** Enter (compact) or Ctrl/Cmd+Enter. */
    onSubmit?: () => void;
    onFiles?: (files: File[]) => void;
    /** At the end of the row of buttons, for example attach and send. */
    actions?: ReactNode;
    invalid?: boolean;
    describedBy?: string;
};

// The editor's code is large, so it comes when a ticket or the "Raise ticket" window is opened.
const Placeholder = () => <div role="status" aria-label="Loading the editor" className="min-h-20 rounded-lg border bg-background px-3 py-2 text-sm text-muted-foreground">Loading…</div>;
const Unavailable = () => <div role="alert" className="rounded-lg border bg-background px-3 py-2 text-sm text-destructive">The editor couldn&apos;t be loaded. Check your connection, then reload the page.</div>;

export const TicketEditor = lazyWindow<TicketEditorProps>(() => import("./ticket-editor-box").then((loaded) => loaded.TicketEditorBox), { loading: Placeholder, failed: Unavailable });
