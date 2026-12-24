"use client";

import { lazyWindow } from "@/components/common/lazy-window";

// The rich-text editor (TipTap and ProseMirror, about 400 KB of script) for places where it sits inside a
// window that most visits never open, such as "Send email" on a lead. The template builder, where the
// editor is the page, imports rich-text-editor directly.
const load = () => import("./rich-text-editor");

/** Starts the download early (when "Send email" is clicked), so the editor is there when the window opens. */
export function preloadRichTextEditor() {
  void load().catch(() => undefined);
}

// The editor's own outline (toolbar row, then the text area), so the window doesn't change size when
// the editor arrives. "ProseMirror" lets a parent's min-height rule for the text area apply here too.
function EditorPlaceholder() {
  return (
    <div className="rounded-xl border bg-background" role="status" aria-label="Loading the editor">
      <div className="h-[41px] border-b" />
      <div className="ProseMirror min-h-28 px-3 py-2 text-sm text-muted-foreground">Loading…</div>
    </div>
  );
}

// The code couldn't be fetched (offline, or a new release while the tab was open): the editor's place
// says so, and lazyWindow's message offers a reload. The window around it stays open.
function EditorUnavailable() {
  return (
    <div className="rounded-xl border bg-background px-3 py-2 text-sm text-destructive" role="alert">
      The editor couldn&apos;t be loaded. Check your connection, then reload the page.
    </div>
  );
}

export const RichTextEditor = lazyWindow(() => load().then((loaded) => loaded.RichTextEditor), { loading: EditorPlaceholder, failed: EditorUnavailable });
