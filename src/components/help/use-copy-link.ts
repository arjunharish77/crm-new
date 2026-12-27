"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** Copies the address of a help page, or of one step of it, and says so for a moment. */
export function useCopyLink(path: string) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = useCallback(async (part?: string) => {
    try { await navigator.clipboard.writeText(`${window.location.origin}/help/${path}${part ? `#${part}` : ""}`); } catch { return false; }
    clearTimeout(timer.current);
    setCopied(true);
    timer.current = setTimeout(() => setCopied(false), 2000);
    return true;
  }, [path]);
  /** For a click anywhere on the page: the number of a step or the mark after a heading. */
  const copyFrom = useCallback((event: { target: EventTarget | null; preventDefault: () => void }) => {
    const mark = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-copy-link]") : null;
    if (!mark?.dataset.copyLink) return false;
    event.preventDefault();
    void copy(mark.dataset.copyLink);
    return true;
  }, [copy]);
  return { copied, copy, copyFrom };
}
