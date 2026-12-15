"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { EmailPreview } from "@/components/communications/templates/builder/email-preview";
import type { ApprovedTemplateReadResponse } from "@/components/communications/templates/builder/types";

// Communications P3 WP-3O follow-up: the composer's preview of the picked template version, from the
// read-only approved-version API (sandboxed HTML; fields the viewer can't read show as •••). Works
// for campaign managers who aren't workspace admins; nothing here can change the template.

export function approvedTemplatePath(id: string, loadImages = false) {
  return `/communications/templates/approved/${encodeURIComponent(id)}${loadImages ? "?loadImages=true" : ""}`;
}

export function ApprovedTemplatePreview({ templateId }: { templateId: string }) {
  const [state, setState] = useState<{ key: string; data: ApprovedTemplateReadResponse | null; error: string | null } | null>(null);
  const [loadImages, setLoadImages] = useState(false);
  const key = `${templateId}:${loadImages}`;

  useEffect(() => {
    let live = true;
    apiFetch<ApprovedTemplateReadResponse>(approvedTemplatePath(templateId, loadImages))
      .then((data) => { if (live) setState({ key, data, error: null }); })
      .catch((error) => {
        const status = (error as { status?: number })?.status;
        const message = status === 404 ? "This version isn't approved, or its template was archived." : status === 403 ? "You can't preview templates." : "The preview couldn't be loaded.";
        if (live) setState({ key, data: null, error: message });
      });
    return () => { live = false; };
  }, [templateId, loadImages, key]);

  const current = state?.key === key ? state : null;
  return (
    <div className="space-y-2" data-approved-template-preview>
      {current?.data?.template.description ? <p className="text-xs text-muted-foreground">{current.data.template.description}</p> : null}
      <EmailPreview preview={current?.data?.preview ?? null} loading={!current} loadImages={loadImages} onLoadImagesChange={setLoadImages} error={current?.error ?? null} />
    </div>
  );
}
