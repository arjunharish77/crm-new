"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { sendEmailBlockedReason, type ComposerRecordType, type EmailComposerContext } from "@/components/communications/composer/types";
import { preloadRichTextEditor } from "@/components/communications/templates/builder/rich-text-editor-lazy";

// Record email composer (piece 2): the record page's one source of truth for "Send email". Loads what
// the composer needs once (and again when the record's email or its do-not-contact flags change, and
// each time the composer is opened), so the header button and the phone action bar share it.

const FLAGS_CHANGED = "unnatify:contact-flags-changed";

/** ContactFlagsCard calls this after a flag change, so an open record page re-checks Do not Email. */
export function emitContactFlagsChanged() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(FLAGS_CHANGED));
}

export type EmailComposerState = ReturnType<typeof useEmailComposer>;

export function useEmailComposer(entityType: ComposerRecordType, entityId: string | null | undefined, refreshKey?: string | null) {
  const [context, setContext] = useState<EmailComposerContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async (): Promise<EmailComposerContext | null> => {
    if (!entityId) return null;
    const call = ++latest.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({ entityType, entityId });
      const fresh = await apiFetch<EmailComposerContext>(`/communications/compose/email?${params.toString()}`);
      if (call === latest.current) {
        setContext(fresh);
        setError(null);
      }
      return fresh;
    } catch (caught: unknown) {
      if (call === latest.current) setError(caught instanceof Error && caught.message ? caught.message : "Email isn't available for this record.");
      return null;
    } finally {
      if (call === latest.current) setLoading(false);
    }
  }, [entityType, entityId]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  useEffect(() => {
    const listener = () => { load(); };
    window.addEventListener(FLAGS_CHANGED, listener);
    return () => window.removeEventListener(FLAGS_CHANGED, listener);
  }, [load]);

  /** Re-checks first: opens only when the record can still be emailed; otherwise returns the reason. */
  const openComposer = useCallback(async (): Promise<string | null> => {
    // The editor's code downloads while the record is re-checked, so it's ready when the window opens.
    preloadRichTextEditor();
    const fresh = await load();
    const reason = sendEmailBlockedReason({ context: fresh, loading: false, error: fresh ? null : "Email isn't available for this record." });
    if (!reason) setOpen(true);
    return reason;
  }, [load]);

  return {
    entityType,
    entityId: entityId ?? null,
    context,
    loading,
    error,
    open,
    setOpen,
    reload: load,
    openComposer,
    blockedReason: sendEmailBlockedReason({ context, loading, error }),
  };
}
