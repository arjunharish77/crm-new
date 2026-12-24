"use client";

import { useEffect, useRef, useState } from "react";
import { Monitor, Smartphone } from "lucide-react";
import type { PreviewResponse } from "@/components/communications/templates/builder/types";
import { linkDecisionText } from "@/components/communications/templates/builder/issue-copy";
import { segmentedItemClass, segmentedListClass } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import { Checkbox } from "@/components/ui/checkbox";

// Communications P3 WP-3C: the sandboxed preview. The HTML comes from the server (rendered,
// sanitized, link policy applied, preview values filled in, links made inert, CSP meta added) and
// is shown in <iframe sandbox="" srcdoc>: an empty sandbox means no scripts, no forms, no popups, no
// navigation of this page and a unique origin. Desktop (680 px) and mobile (375 px) widths.
// UI audit TB-24: the email is always laid out at the true width and scaled down to fit the column
// (CSS transform), with the scale shown ("Shown at 74%"), instead of silently squeezing it.

export const PREVIEW_WIDTHS = { desktop: 680, mobile: 375 } as const;
export const PREVIEW_HEIGHTS = { normal: 640, tall: 1400 } as const;

/** How much the true-width email must shrink to fit `available` pixels (never enlarged). */
export function previewScale(available: number | null, width: number): number {
  if (!available || available <= 0 || available >= width) return 1;
  return Math.max(0.25, Math.floor((available / width) * 100) / 100);
}

export function EmailPreview({
  preview,
  loading,
  loadImages,
  onLoadImagesChange,
  error,
  hint,
  variableLabel,
}: {
  preview: PreviewResponse | null;
  loading: boolean;
  loadImages: boolean;
  onLoadImagesChange: (value: boolean) => void;
  error?: string | null;
  /** What the preview is waiting for, when nothing is wrong yet. */
  hint?: string | null;
  /** Optional (TB-07): the label to show for a variable key in the masked / missing lists. */
  variableLabel?: (key: string) => string;
}) {
  const [device, setDevice] = useState<keyof typeof PREVIEW_WIDTHS>("desktop");
  const [tall, setTall] = useState(false);
  const frameBox = useRef<HTMLDivElement | null>(null);
  const [available, setAvailable] = useState<number | null>(null);
  useEffect(() => {
    const element = frameBox.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setAvailable(Math.floor(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const width = PREVIEW_WIDTHS[device];
  const height = tall ? PREVIEW_HEIGHTS.tall : PREVIEW_HEIGHTS.normal;
  const scale = previewScale(available, width);
  const name = (key: string) => (variableLabel ? variableLabel(key) : key);
  const decisions = preview?.links?.links ?? [];
  return (
    <div className="space-y-3" aria-busy={loading}>
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Preview width" className={segmentedListClass}>
          {(["desktop", "mobile"] as const).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={device === key}
              onClick={() => setDevice(key)}
              className={segmentedItemClass(device === key)}
            >
              {key === "desktop" ? <Monitor aria-hidden /> : <Smartphone aria-hidden />}
              {key === "desktop" ? "Desktop" : "Mobile"}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-1.5 text-xs">
          <Checkbox checked={loadImages} onCheckedChange={(checked) => onLoadImagesChange(checked === true)} />
          Load remote images
        </label>
        <label className="flex items-center gap-1.5 text-xs">
          <Checkbox checked={tall} onCheckedChange={(checked) => setTall(checked === true)} />
          Taller preview
        </label>
        {loading ? <span className="text-xs text-muted-foreground" role="status">Updating preview…</span> : null}
      </div>
      {error ? <p className="rounded-lg border border-destructive/40 bg-destructive/5 p-2 text-sm text-destructive" role="alert">{error}</p> : null}
      {hint ? <p className="text-sm text-muted-foreground">{hint}</p> : null}
      {preview?.subject ? <p className="text-sm"><span className="text-muted-foreground">Subject: </span>{preview.subject}</p> : null}
      <div ref={frameBox} className="overflow-hidden rounded-xl border bg-muted/40 p-2">
        {preview?.html ? (
          <div className="mx-auto" style={{ width: Math.round(width * scale), height: Math.round(height * scale) }}>
            <iframe
              title={`Email preview (${device}, ${width} pixels wide)`}
              sandbox=""
              srcDoc={preview.html}
              referrerPolicy="no-referrer"
              loading="lazy"
              style={{ width, height, transform: scale < 1 ? `scale(${scale})` : undefined, transformOrigin: "top left" }}
              className="block rounded-lg border bg-white"
            />
          </div>
        ) : (
          <p className="p-4 text-center text-sm text-muted-foreground">{loading ? "Rendering…" : "The preview appears here."}</p>
        )}
      </div>
      {preview?.html ? (
        <p className="text-xs text-muted-foreground" data-testid="preview-scale">
          {device === "desktop" ? "Desktop" : "Mobile"}: {width} pixels wide{scale < 1 ? `, shown at ${Math.round(scale * 100)}% to fit` : ""}.
        </p>
      ) : null}
      {preview?.note ? <p className="text-xs text-muted-foreground">{preview.note}</p> : null}
      {preview?.masked.length ? <p className="text-xs text-muted-foreground">Hidden from you, shown as •••: {preview.masked.map(name).join(", ")}</p> : null}
      {preview?.missing.length ? <p className="text-xs text-destructive">Required but empty (a send would fail): {preview.missing.map(name).join(", ")}</p> : null}
      {preview?.checks ? (
        <div className="space-y-1">
          <h3 className="text-sm font-medium">Checks</h3>
          <p className="text-xs text-muted-foreground">
            {Math.ceil(preview.checks.stats.htmlBytes / 1024)} KB · {preview.checks.stats.linkCount} links · {preview.checks.stats.imageCount} images
          </p>
          {preview.checks.issues.length ? (
            <ul className="space-y-1" aria-label="Accessibility and size checks">
              {preview.checks.issues.map((issue, index) => (
                <li key={`${issue.code}-${index}`} className={cn("text-xs", issue.severity === "error" ? "text-destructive" : "text-amber-700 dark:text-amber-400")}>
                  {issue.severity === "error" ? "Must fix: " : "Check: "}
                  {issue.message}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">No accessibility or size problems found.</p>
          )}
        </div>
      ) : null}
      {decisions.length ? (
        <details className="text-xs">
          <summary className="cursor-pointer font-medium">Links ({preview?.links?.trackedLinkCount ?? 0} of {decisions.length} tracked)</summary>
          <p className="mt-1 text-muted-foreground">
            {preview?.links?.marketing
              ? "Marketing email: clicks and opens are tracked by default (opens are estimates). Unsubscribe, preference, email and phone links are never tracked."
              : "Not marketing: no link is tracked and no UTM is added."}
          </p>
          <ul className="mt-1 space-y-0.5">
            {decisions.map((link) => (
              <li key={link.id} className="break-all">
                <span className="font-medium">{link.label || "(no text)"}</span>: {linkDecisionText(link.decision, link.track)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
