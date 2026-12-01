"use client";

import { useEffect, useRef, type ReactNode } from "react";

// A modal confirmation built on the native <dialog>: focus moves into it, Escape cancels, and
// focus returns to the button that opened it.
export function CmsDialog({ open, title, children, confirmLabel, cancelLabel = "Cancel", onConfirm, onClose, busy = false, confirmDisabled = false, tone = "primary" }: {
  open: boolean; title: string; children: ReactNode; confirmLabel?: string; cancelLabel?: string;
  onConfirm?: () => void; onClose: () => void; busy?: boolean; confirmDisabled?: boolean; tone?: "primary" | "danger";
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) { opener.current = document.activeElement; dialog.showModal(); }
    if (!open && dialog.open) { dialog.close(); (opener.current as HTMLElement | null)?.focus?.(); }
  }, [open]);
  return <dialog ref={ref} className="cms-dialog" aria-labelledby="cms-dialog-title" onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <h2 id="cms-dialog-title">{title}</h2>
    <div className="cms-dialog-body">{children}</div>
    <div className="cms-dialog-actions">
      <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>{onConfirm ? cancelLabel : "Close"}</button>
      {onConfirm ? <button type="button" className={`btn ${tone === "danger" ? "danger" : "primary"}`} onClick={onConfirm} disabled={busy || confirmDisabled} aria-busy={busy}>{busy ? "Working…" : confirmLabel}</button> : null}
    </div>
  </dialog>;
}
